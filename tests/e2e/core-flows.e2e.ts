/**
 * The flows a release must not break, driven through the UI the way a user
 * does: import a VCF, filter it, classify a variant, export, delete the case.
 * Runs in CI (`make core-flow-gates`). The steps share one app and one database,
 * so a failure stops the ones after it.
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test'
import AdmZip from 'adm-zip'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { resolveAppPath } from './helpers/electron-app'
import { ensureSidebarVisible, selectCaseByName } from './helpers/perf-fixture'
import { launchSeededApp, stubOpenDialog, stubSaveDialog } from './helpers/seeded-app'

const VCF_PATH = resolveAppPath('tests/test-data/vcf/single-sample.vep.vcf.gz')
const CASE_NAME = 'core-flow'
const GENE = 'SF3A1'

test.describe.configure({ mode: 'serial' })

let app: ElectronApplication
let window: Page
let exportDirectory: string
let importedCount = 0
let filteredCount = 0

// The Shortlist tab's table stays mounted, hidden, behind the variant table.
const rows = () => window.locator('.v-main tbody tr.v-data-table__tr:visible')
const resultCount = () => window.locator('.results-chip:visible')

async function shownCount(): Promise<number> {
  const text = await resultCount().locator('strong').textContent()
  return Number((text ?? '').replace(/\D/g, ''))
}

/** The Gene column of the exported workbook's variant sheet; empty until it is written. */
function exportedGenes(path: string): string[] {
  if (!existsSync(path)) return []
  const sheet = new AdmZip(path).readAsText('xl/worksheets/sheet1.xml')
  const cells = [...sheet.matchAll(/<c r="([A-Z]+)(\d+)"[^>]*>(?:<is><t[^>]*>)?([^<]*)/g)]
  const geneColumn = cells.find(([, , row, text]) => row === '1' && text === 'Gene')?.[1]
  return cells.filter(([, column, row]) => column === geneColumn && row !== '1').map((c) => c[3])
}

async function filterByGene(): Promise<void> {
  await window.getByRole('button', { name: 'Filter Gene' }).click()
  await window.getByRole('combobox', { name: 'Filter Gene' }).fill(GENE)
  await window.getByRole('option', { name: GENE, exact: true }).click()
  await window.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(rows().first()).toContainText(GENE)
}

test.beforeAll(async () => {
  app = await launchSeededApp('database')
  window = await app.firstWindow()
  exportDirectory = mkdtempSync(join(tmpdir(), 'varlens-e2e-export-'))
})

test.afterAll(async () => {
  await app?.close()
  if (exportDirectory) rmSync(exportDirectory, { recursive: true, force: true })
})

test('imports a VCF through the wizard and shows its variants', async () => {
  await stubOpenDialog(app, VCF_PATH)
  await window.getByRole('button', { name: 'Import Variants' }).click()
  await window.locator('.import-source-card', { hasText: 'Single File' }).click()
  await window.getByRole('textbox', { name: 'Case name' }).fill(CASE_NAME)
  await window.getByRole('button', { name: 'Import 1 sample' }).click()
  await window.getByRole('button', { name: 'Done' }).click({ timeout: 60_000 })

  await selectCaseByName(window, CASE_NAME)
  await expect(rows().first()).toBeVisible()
  importedCount = await shownCount()
  expect(importedCount).toBeGreaterThan(100)
})

test('filters the table by gene', async () => {
  await filterByGene()
  await expect.poll(shownCount).toBeLessThan(importedCount)
  filteredCount = await shownCount()
  expect(filteredCount).toBeGreaterThan(0)
  for (const row of await rows().all()) await expect(row).toContainText(GENE)
})

test('exports exactly the filtered variants', async () => {
  const target = join(exportDirectory, 'core-flow.xlsx')
  await stubSaveDialog(app, target)
  await window.getByRole('button', { name: 'Export' }).click()
  await expect.poll(() => exportedGenes(target), { timeout: 30_000 }).toHaveLength(filteredCount)
  expect([...new Set(exportedGenes(target))]).toEqual([GENE])
})

test('keeps an ACMG classification after the window reloads', async () => {
  const classify = rows().first().getByRole('button', { name: /ACMG/ })
  await classify.click()
  await window.locator('.v-overlay--active .v-chip', { hasText: /^\s*LP\s*$/ }).click()
  await expect(classify).toContainText('LP')

  await window.reload()
  await selectCaseByName(window, CASE_NAME)
  await filterByGene()
  await expect(rows().getByText('LP', { exact: true })).toHaveCount(1)
})

test('deletes the case', async () => {
  await ensureSidebarVisible(window)
  const item = window.locator('.v-navigation-drawer .v-list-item', { hasText: CASE_NAME })
  await item.click({ button: 'right' })
  await window.getByRole('menuitem', { name: 'Delete' }).click()
  await window.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(item).toHaveCount(0)
  // The list drops the row at once; the rows themselves go in a background job.
  await expect
    .poll(async () => await window.evaluate(async () => await window.api.cases.list()))
    .toEqual([])
})
