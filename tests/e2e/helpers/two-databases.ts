/** Two databases whose cases have the same ids, for what must not get from one into the other. */
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dismissDisclaimerIfPresent, showOpenDatabase, waitForAppShell } from './electron-app'
import { PERF_FIXTURE_PATH, selectCaseByName } from './perf-fixture'
import { launchSeededApp, stubOpenDialog, stubSaveDialog } from './seeded-app'

export const PASSPHRASE = 'synthetic-pass-123'

export async function importCase(app: ElectronApplication, page: Page, name: string): Promise<number> {
  await stubOpenDialog(app, PERF_FIXTURE_PATH)
  return page.evaluate(
    async ([file, caseName]) => {
      await window.api.import.selectFile()
      const result = await window.api.import.start(file, caseName, { genomeBuild: 'GRCh38' })
      if (!('caseId' in result)) throw new Error(JSON.stringify(result))
      return result.caseId as number
    },
    [PERF_FIXTURE_PATH, name] as const
  )
}

export async function createDatabase(app: ElectronApplication, page: Page, path: string): Promise<void> {
  await stubSaveDialog(app, path)
  await page.evaluate(
    async ([file, passphrase]) => {
      await window.api.database.selectSaveLocation('new.db')
      const first = (await window.api.database.create(file)) as { needsPassphraseSetup?: boolean }
      if (first.needsPassphraseSetup === true) {
        await window.api.database.create(file, undefined, passphrase)
      }
    },
    [path, PASSPHRASE] as const
  )
  await showOpenDatabase(page)
}

export interface TwoDatabases {
  app: ElectronApplication
  page: Page
  dir: string
  /** Case 1 is alpha in a.db and beta in b.db. */
  caseId: number
  open: (name: 'a' | 'b') => Promise<void>
}

/** Two unencrypted databases, which open without a question; a.db is open, with alpha shown. */
export async function withTwoDatabases(run: (databases: TwoDatabases) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'varlens-switch-'))
  const app = await launchSeededApp('database')
  try {
    const page = await app.firstWindow()
    const open: TwoDatabases['open'] = async (name) => {
      const answer = await page.evaluate(
        async (path) => window.api.database.open(path),
        join(dir, `${name}.db`)
      )
      expect(answer).toMatchObject({ success: true })
      await showOpenDatabase(page)
    }
    let caseId = 0
    for (const [name, caseName] of [
      ['b', 'beta'],
      ['a', 'alpha']
    ] as const) {
      const path = join(dir, `${name}.db`)
      writeFileSync(path, '')
      await stubOpenDialog(app, path)
      await page.evaluate(() => window.api.database.selectFile())
      await open(name)
      caseId = await importCase(app, page, caseName)
    }
    await page.reload()
    await waitForAppShell(page)
    await dismissDisclaimerIfPresent(page)
    await selectCaseByName(page, 'alpha')
    await page.locator('.v-data-table tbody tr').first().waitFor()
    await run({ app, page, dir, caseId, open })
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Main answers these calls `ms` later, as with a large file or a busy disk: the work is
 * done `last`, or at once and only its answer takes long.
 */
export async function slowDown(
  app: ElectronApplication,
  channel: string,
  ms: number,
  work: 'last' | 'first' = 'last'
): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, [name, wait, order]) => {
      type Handler = (...args: unknown[]) => unknown
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
        ._invokeHandlers
      const answer = handlers.get(name)!
      handlers.set(name, async (...args) => {
        const done = order === 'first' ? answer(...args) : undefined
        await new Promise((resolve) => setTimeout(resolve, wait))
        return done ?? answer(...args)
      })
    },
    [channel, ms, work] as const
  )
}

export async function pickDatabase(page: Page, name: string): Promise<void> {
  await page.getByTestId('database-picker').click()
  await page.locator('.v-list-item').filter({ hasText: name }).first().click()
}

export const storedComments = (page: Page, caseId: number): Promise<string[]> =>
  page.evaluate(async (id) => {
    const variants = (await window.api.variants.query(id, {}, 0, 50)) as unknown as {
      data: { id: number; chr: string; pos: number; ref: string; alt: string }[]
    }
    const found: string[] = []
    for (const { chr, pos, ref, alt } of variants.data) {
      const row = (await window.api.annotations.getForVariant(id, chr, pos, ref, alt)) as {
        global?: { global_comment?: string | null } | null
        perCase?: { per_case_comment?: string | null } | null
      }
      found.push(row.global?.global_comment ?? '', row.perCase?.per_case_comment ?? '')
    }
    return found.filter((comment) => comment !== '')
  }, caseId)
