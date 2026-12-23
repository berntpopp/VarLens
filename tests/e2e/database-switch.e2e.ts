import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dismissDisclaimerIfPresent, waitForAppShell } from './helpers/electron-app'
import { PERF_FIXTURE_PATH, selectCaseByName } from './helpers/perf-fixture'
import { launchSeededApp, stubOpenDialog, stubSaveDialog } from './helpers/seeded-app'

const PASSPHRASE = 'synthetic-pass-123'

async function importCase(app: ElectronApplication, page: Page, name: string): Promise<number> {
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

async function createDatabase(app: ElectronApplication, page: Page, path: string): Promise<void> {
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
}

test('a change made while another database opens does not reach that database', async () => {
  test.setTimeout(150_000)
  const dir = mkdtempSync(join(tmpdir(), 'varlens-switch-'))
  const app = await launchSeededApp('database')
  try {
    const page = await app.firstWindow()
    const [pathA, pathB] = [join(dir, 'a.db'), join(dir, 'b.db')]
    await createDatabase(app, page, pathA)
    const idInA = await importCase(app, page, 'alpha')
    await createDatabase(app, page, pathB)
    const idInB = await importCase(app, page, 'beta')
    expect(idInB).toBe(idInA)

    const outcome = await page.evaluate(
      async ([a, b, passphrase, caseId]) => {
        const open = async (path: string): Promise<void> => {
          const result = (await window.api.database.open(path, passphrase)) as { success?: boolean }
          if (result.success !== true) throw new Error(JSON.stringify(result))
        }
        await open(a)
        const category = 'Clinical Note'
        const control = await window.api.caseComments.create(caseId, category, 'before')
        if ('code' in control) throw new Error(JSON.stringify(control))
        let done = false
        const opening = open(b).then(() => (done = true))
        const writes: Promise<boolean>[] = []
        while (!done) {
          writes.push(
            window.api.caseComments.create(caseId, category, 'for alpha').then(
              (answer) => !('code' in answer),
              () => false
            )
          )
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
        await opening
        const saved = (await Promise.all(writes)).filter(Boolean).length
        const inB = (await window.api.caseComments.list(caseId)) as unknown[]
        await open(a)
        const inA = (await window.api.caseComments.list(caseId)) as unknown[]
        return { tried: writes.length, saved, inA: inA.length - 1, inB: inB.length }
      },
      [pathA, pathB, PASSPHRASE, idInA] as const
    )

    expect(outcome.tried).toBeGreaterThan(0)
    expect(outcome.inB).toBe(0)
    expect(outcome.inA).toBe(outcome.saved)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

interface TwoDatabases {
  app: ElectronApplication
  page: Page
  dir: string
  /** Case 1 is alpha in a.db and beta in b.db. */
  caseId: number
  open: (name: 'a' | 'b') => Promise<void>
}

/** Two unencrypted databases, which open without a question; a.db is open, with alpha shown. */
async function withTwoDatabases(run: (databases: TwoDatabases) => Promise<void>): Promise<void> {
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

/** Main answers these calls `ms` later, as with a large file or a busy disk. */
async function slowDown(app: ElectronApplication, channel: string, ms: number): Promise<void> {
  await app.evaluate(
    ({ ipcMain }, [name, wait]) => {
      type Handler = (...args: unknown[]) => unknown
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })
        ._invokeHandlers
      const answer = handlers.get(name)!
      handlers.set(name, async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, wait))
        return answer(...args)
      })
    },
    [channel, ms] as const
  )
}

async function pickDatabase(page: Page, name: string): Promise<void> {
  await page.getByTestId('database-picker').click()
  await page.locator('.v-list-item').filter({ hasText: name }).first().click()
}

const storedComments = (page: Page, caseId: number): Promise<string[]> =>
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

test('text typed around the opening of another database stays in its own', async () => {
  test.setTimeout(150_000)
  await withTwoDatabases(async ({ app, page, caseId, open }) => {
    await page.locator('.v-data-table tbody tr').first().locator('td').nth(4).click()
    const field = (label: string): Locator =>
      page.locator('.comment-block').filter({ hasText: label }).locator('.editable-text')
    await field('Global Comment').click()
    await page.keyboard.type('typed before')
    // The save is still on its way when the other database is picked.
    await slowDown(app, 'annotations:upsertGlobal', 1000)
    await slowDown(app, 'database:open', 3000)
    await pickDatabase(page, 'b.db')

    // While it opens, the fields of alpha are still on the screen.
    await expect(field('Global Comment')).toContainText('typed before')
    const box = (await field('Case Comment').boundingBox())!
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await page.waitForTimeout(300)
    await page.keyboard.type('typed meanwhile')
    await expect(page.getByTestId('database-picker')).toContainText('a.db')

    await expect(page.getByTestId('database-picker')).toContainText('b.db', { timeout: 20_000 })
    await expect(page.locator('.v-snackbar')).toContainText('Switched to b.db')
    await expect(field('Case Comment')).toHaveCount(0)
    await page.waitForTimeout(1500) // a late save would have arrived by now
    expect(await storedComments(page, caseId)).toEqual([])
    // Whatever is sent from the new views is saved.
    await page.evaluate(async (id) => {
      const answer = await window.api.caseComments.create(id, 'Clinical Note', 'for beta')
      if ('code' in answer) throw new Error(answer.message)
    }, caseId)
    await open('a')
    expect(await storedComments(page, caseId)).toEqual(['typed before'])
  })
})

test('an export asked for in one database never holds the data of the next', async () => {
  test.setTimeout(150_000)
  await withTwoDatabases(async ({ app, page, dir, caseId }) => {
    const file = join(dir, 'export.xlsx')
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 2000))
        return { canceled: false, filePath }
      }) as unknown as typeof dialog.showSaveDialog
    }, file)
    const answers = await page.evaluate(
      async ([id, a, b]) => {
        const seen: unknown[] = []
        for (const kind of ['variants', 'cohort']) {
          await window.api.database.open(a)
          const exported =
            kind === 'variants'
              ? window.api.export.variants(id, {}, 'alpha')
              : window.api.export.cohort({} as never)
          // Past the count, while the save dialog is open.
          await new Promise((resolve) => setTimeout(resolve, 500))
          await window.api.database.open(b)
          seen.push(await exported)
        }
        return seen
      },
      [caseId, join(dir, 'a.db'), join(dir, 'b.db')] as const
    )
    for (const answer of answers) {
      expect(answer).toMatchObject({ userMessage: expect.stringContaining('Another database') })
    }
    expect(existsSync(file)).toBe(false)

    // Without a switch the same export is written.
    const undisturbed = await page.evaluate(
      async (id) => window.api.export.variants(id, {}, 'beta'),
      caseId
    )
    expect(undisturbed).toMatchObject({ success: true })
    expect(existsSync(file)).toBe(true)
  })
})

test('encrypting the open database keeps the open case and its variants', async () => {
  test.setTimeout(150_000)
  await withTwoDatabases(async ({ page }) => {
    const rows = page.locator('.v-data-table tbody tr')
    const count = await rows.count()
    await rows.first().evaluate((row) => row.setAttribute('data-kept', ''))
    await page.getByTestId('database-picker').click()
    await page
      .locator('.v-list-item')
      .filter({ hasText: /Encrypt/ })
      .first()
      .click()
    await page.getByLabel(/I understand and want to encrypt/).check()
    const passphrases = page.locator('.v-dialog input[type=password]')
    if ((await passphrases.count()) === 0) await page.getByLabel(/Also set a recovery/).check()
    await passphrases.nth(0).fill(PASSPHRASE)
    await passphrases.nth(1).fill(PASSPHRASE)
    await page.getByRole('button', { name: 'Encrypt Database' }).click()
    await page.getByText('Database Encrypted').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(1500)

    await expect(page.locator('.context-indicator')).toContainText('alpha')
    await expect(rows).toHaveCount(count)
    await expect(page.locator('[data-kept]')).toHaveCount(1)
    await expect(page.locator('.v-snackbar').filter({ hasText: 'Switched to' })).toHaveCount(0)
  })
})
