/** A database file on a network drive that stops answering, see helpers/hanging-drive.c. */
import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dismissDisclaimerIfPresent,
  launchElectronApp,
  waitForAppShell
} from './helpers/electron-app'
import {
  endApp,
  measureMain,
  openNewDatabase,
  simulateDrive,
  withHangingDrive
} from './helpers/hanging-drive'
import { PASSPHRASE, pickDatabase, storedComments } from './helpers/two-databases'

/** The longest that a click may wait for the main process, on a busy test machine. */
const FROZEN_MS = 1_500
/** By then the app must have noticed that the drive is gone. */
const NOTICED = { timeout: 30_000 }

const picker = (page: Page): Locator => page.getByTestId('database-picker')
const notice = (page: Page): Locator => page.getByTestId('drive-notice')
const row = (page: Page, index: number): Locator =>
  page.locator('.v-data-table tbody tr').nth(index).locator('td').nth(4)
const comment = (page: Page): Locator =>
  page.locator('.comment-block').filter({ hasText: 'Global Comment' })

async function stay(page: Page): Promise<void> {
  // The page behind the dialog is inert, which Playwright takes for covered.
  const button = page.getByTestId('database-switch-stay')
  await button.waitFor()
  const box = (await button.boundingBox())!
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
}

/** Resolves with how long the app took to end. */
async function quit(app: Awaited<ReturnType<typeof launchElectronApp>>['app']): Promise<number> {
  const start = Date.now()
  const isOver = new Promise((resolve) => app.process().once('exit', resolve))
  await app.evaluate(({ app: electron }) => electron.quit()).catch(() => undefined)
  await isOver
  return Date.now() - start
}

test.setTimeout(170_000)

test('in ordinary use the main thread stays away from the database file', async () => {
  await withHangingDrive(async ({ app, page, watchMain, driveFile }) => {
    const touched = watchMain(app)
    await row(page, 0).click()
    await comment(page).locator('.editable-text').click()
    await page.keyboard.type('saved')
    await row(page, 1).click()
    await expect.poll(() => page.evaluate(() => window.api.jobs.list())).toBeTruthy()
    await pickDatabase(page, 'b.db')
    await expect(picker(page)).toContainText('b.db')
    await pickDatabase(page, 'a.db')
    await expect(picker(page)).toContainText('a.db')
    await page.evaluate((file) => window.api.database.showInFolder(file), driveFile)
    await page.waitForTimeout(3_000)
    expect(touched()).toEqual([])
  })
})

test('opening on a drive that does not answer can be cancelled, and it may come back', async () => {
  await withHangingDrive(async ({ app, page, hang, comeBack }) => {
    await pickDatabase(page, 'b.db')
    await expect(picker(page)).toContainText('b.db')
    const longest = measureMain(app)
    hang()
    for (let i = 0; i < 2; i++) {
      await pickDatabase(page, 'a.db')
      await expect(page.getByTestId('database-switch-dialog')).toContainText('a.db')
      const start = Date.now()
      await stay(page)
      await expect(page.getByTestId('database-switch-dialog')).toHaveCount(0)
      expect(Date.now() - start).toBeLessThan(FROZEN_MS)
    }
    await expect(picker(page)).toContainText('b.db')
    expect(longest()).toBeLessThan(FROZEN_MS)

    comeBack()
    await page.waitForTimeout(2_000)
    await expect(picker(page)).toContainText('b.db')
    await pickDatabase(page, 'a.db')
    await expect(picker(page)).toContainText('a.db')
  })
})

test('a drive that goes away in use: nothing freezes, typed text stays, all goes on later', async () => {
  await withHangingDrive(async ({ app, page, caseId, hang, comeBack }) => {
    await row(page, 0).click()
    const text = comment(page).locator('.editable-text')
    await expect(text).toBeVisible()
    const longest = measureMain(app)
    hang()
    await row(page, 1).click()
    await expect(notice(page)).toContainText('a.db', NOTICED)
    await expect(notice(page)).toContainText('does not answer', NOTICED)

    await text.click()
    await page.keyboard.type('typed while it was away')
    await page.keyboard.press('Tab')
    await page.waitForTimeout(1_000)
    const field = comment(page).locator('textarea').first()
    await expect(field).toHaveValue('typed while it was away')
    expect(longest()).toBeLessThan(FROZEN_MS)

    comeBack()
    await expect(notice(page)).toHaveCount(0, NOTICED)
    // It was refused, not kept for later.
    expect(await storedComments(page, caseId)).toEqual([])
    await expect(page.locator('.v-data-table tbody tr').first()).toBeVisible()
    await expect(field).toHaveValue('typed while it was away')
    await field.click()
    await page.keyboard.press('Tab')
    await expect.poll(() => storedComments(page, caseId)).toEqual(['typed while it was away'])
    expect(longest()).toBeLessThan(FROZEN_MS)
  })
})

test('of saves around the loss of the drive exactly those are stored that were confirmed', async () => {
  await withHangingDrive(async ({ page, caseId, hang, comeBack }) => {
    const outcome = page.evaluate(async (id) => {
      const confirmed: string[] = []
      let failed = 0
      const save = async (writer: string): Promise<void> => {
        for (let i = 0; failed < 4; i++) {
          const text = `${writer}${i}`
          const answer = await window.api.caseComments.create(id, 'Clinical Note', text)
          if ('code' in answer) failed++
          else confirmed.push(text)
        }
      }
      await Promise.all(['a', 'b', 'c', 'd'].map(save))
      return confirmed
    }, caseId)
    await page.waitForTimeout(500)
    hang()
    await expect(notice(page)).toContainText('does not answer', NOTICED)
    comeBack()
    await expect(notice(page)).toHaveCount(0, NOTICED)
    const confirmed = await outcome
    await page.waitForTimeout(1_000)
    const stored = await page.evaluate(async (id) => {
      const comments = await window.api.caseComments.list(id)
      if ('code' in comments) throw new Error(comments.message)
      return comments.map(({ content }) => content)
    }, caseId)
    expect(confirmed.length).toBeGreaterThan(0)
    expect(stored.sort()).toEqual(confirmed.sort())
  })
})

test('another database can be opened when the drive never comes back, and the app quits', async () => {
  await withHangingDrive(async ({ app, page, hang }) => {
    const longest = measureMain(app)
    hang()
    await expect(notice(page)).toContainText('does not answer', NOTICED)
    await notice(page).getByRole('button').click()
    await page.locator('.v-list-item').filter({ hasText: 'b.db' }).first().click()
    await expect(picker(page)).toContainText('b.db', { timeout: 10_000 })
    await expect(notice(page)).toHaveCount(0)
    await expect(page.getByText('beta').first()).toBeVisible()
    expect(longest()).toBeLessThan(FROZEN_MS)
    expect(await quit(app)).toBeLessThan(5_000)
  })
})

test('the app quits while its drive does not answer', async () => {
  await withHangingDrive(async ({ app, page, hang }) => {
    hang()
    await row(page, 1).click()
    expect(await quit(app)).toBeLessThan(25_000)
  })
})

test('an encryption that its drive cuts off ends with a message and loses nothing', async () => {
  await withHangingDrive(async ({ app, page, driveFile, hang, comeBack }) => {
    const longest = measureMain(app)
    const encrypting = page.evaluate(
      (recoveryPassphrase) =>
        window.api.database.migrateToEncrypted({ consent: true, recoveryPassphrase }),
      PASSPHRASE
    )
    await page.waitForTimeout(120)
    hang()
    expect(await encrypting).toHaveProperty('message')
    await pickDatabase(page, 'b.db')
    await expect(picker(page)).toContainText('b.db', { timeout: 10_000 })
    expect(longest()).toBeLessThan(FROZEN_MS)

    comeBack()
    const opened = await page.evaluate(
      async ([file, password]) => {
        const plain = await window.api.database.open(file)
        return plain.success ? plain : window.api.database.open(file, password)
      },
      [driveFile, PASSPHRASE]
    )
    expect(opened).toMatchObject({ success: true })
    const cases = await page.evaluate(() => window.api.cases.list())
    expect(cases).toMatchObject([{ name: 'alpha' }])
  })
})

for (const isDefault of [false, true]) {
  const which = isDefault ? 'the default database' : 'the last database'
  test(`the app starts when ${which} is on a drive that does not answer`, async () => {
    const drive = simulateDrive()
    const isolationRoot = mkdtempSync(join(tmpdir(), 'varlens-e2e-'))
    const start = (): ReturnType<typeof launchElectronApp> =>
      drive.launch(() => launchElectronApp({ isolationRoot }))
    let { app, window: page, userDataDir } = await start()
    try {
      await waitForAppShell(page)
      await dismissDisclaimerIfPresent(page)
      await openNewDatabase(app, page, drive.localFile)
      await openNewDatabase(app, page, drive.driveFile)
      await page.evaluate((lastDatabasePath) => {
        const key = 'varlens_user_settings_v1'
        const settings = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
        const reopenLastDatabase = lastDatabasePath !== null
        localStorage.setItem(
          key,
          JSON.stringify({ ...settings, reopenLastDatabase, lastDatabasePath })
        )
      }, isDefault ? null : drive.driveFile)
      await quit(app)
      if (isDefault) symlinkSync(drive.driveFile, join(userDataDir, 'varlens.db'))

      drive.hang()
      ;({ app, window: page } = await start())
      const longest = measureMain(app)
      await waitForAppShell(page)
      if (!isDefault) await stay(page)
      await expect(picker(page)).toContainText('No database', NOTICED)
      await pickDatabase(page, 'b.db')
      await expect(picker(page)).toContainText('b.db')
      expect(longest()).toBeLessThan(FROZEN_MS)
      drive.comeBack()
      await page.waitForTimeout(2_000)
      await expect(picker(page)).toContainText('b.db')
    } finally {
      drive.comeBack()
      await endApp(app)
      for (const dir of [drive.dir, isolationRoot]) rmSync(dir, { recursive: true, force: true })
    }
  })
}
