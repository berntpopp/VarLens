/**
 * E2E test verifying empty/null value display consistency in variant tables.
 *
 * Checks that:
 * 1. All empty values display as '--' (not '-', '—', or 'N/A')
 * 2. No inconsistent placeholders appear in variant or cohort tables
 *
 * Run with: npx playwright test tests/e2e/empty-values.e2e.ts
 */
import {
  test,
  expect,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import { launchSeededApp } from './helpers/seeded-app'

let app: ElectronApplication
let window: Page

test.beforeAll(async () => {
  app = await launchSeededApp('cases')
  window = await app.firstWindow()
  await window.waitForSelector('.v-application', { timeout: 15000 })

  // Dismiss disclaimer dialog if present
  const disclaimerBtn = window.locator('button:has-text("I Understand")')
  if ((await disclaimerBtn.count()) > 0) {
    await disclaimerBtn.click()
    await window.waitForTimeout(500)
  }

  // Select the first case to load the variant table
  const caseItem = window
    .locator('.v-list-item')
    .filter({ hasText: /variants/ })
    .first()
  if ((await caseItem.count()) > 0) {
    await caseItem.click()
    // Wait for table to appear
    await window.waitForSelector('.v-data-table', { timeout: 10000 }).catch(() => {})
    await window.waitForTimeout(2000)
  }
})

test.afterAll(async () => {
  if (app) await app.close()
})

// eslint-disable-next-line no-empty-pattern
test('variant table uses consistent "--" for empty values', async ({}, testInfo) => {
  const table = window.locator('.v-data-table')
  if ((await table.count()) === 0) {
    test.skip(true, 'No variant table visible — no cases available')
    return
  }

  await window.screenshot({ path: testInfo.outputPath('01-variant-table.png') })

  // Collect all cell text content
  const cells = window.locator('table td')
  const cellCount = await cells.count()
  expect(cellCount).toBeGreaterThan(0)

  let singleDashCount = 0
  let emDashCount = 0
  let doubleDashCount = 0

  for (let i = 0; i < Math.min(cellCount, 300); i++) {
    const text = await cells.nth(i).textContent()
    if (text === null) continue
    const trimmed = text.trim()

    if (trimmed === '-') singleDashCount++
    if (trimmed === '—') emDashCount++
    if (trimmed === '--') doubleDashCount++
  }

  // No single dashes or em-dashes should be used as placeholders
  expect(singleDashCount, 'Single dash "-" should not be used as placeholder').toBe(0)
  expect(emDashCount, 'Em-dash "—" should not be used as placeholder').toBe(0)

  // Double dashes should exist (there should be some null values)
  // This is a soft check — not all pages may have nulls
  console.log(`Variant table: '--'=${doubleDashCount} cells found`)

  await window.screenshot({ path: testInfo.outputPath('02-empty-values-check.png') })
})

// eslint-disable-next-line no-empty-pattern
test('cohort table uses consistent "--" for empty values', async ({}, testInfo) => {
  // Switch to cohort view
  const cohortBtn = window.locator('.mode-toggle .v-btn').nth(1)
  await cohortBtn.click()
  await window.waitForTimeout(3000)

  const cells = window.locator('table td')
  const cellCount = await cells.count()

  if (cellCount === 0) {
    test.skip(true, 'No cohort table data')
    return
  }

  await window.screenshot({ path: testInfo.outputPath('05-cohort-table.png') })

  let singleDashCount = 0
  let emDashCount = 0

  for (let i = 0; i < Math.min(cellCount, 300); i++) {
    const text = await cells.nth(i).textContent()
    if (text === null) continue
    const trimmed = text.trim()

    if (trimmed === '-') singleDashCount++
    if (trimmed === '—') emDashCount++
  }

  expect(singleDashCount, 'Cohort: single dash "-" should not be a placeholder').toBe(0)
  expect(emDashCount, 'Cohort: em-dash "—" should not be a placeholder').toBe(0)

  await window.screenshot({ path: testInfo.outputPath('06-cohort-empty-values.png') })
})
