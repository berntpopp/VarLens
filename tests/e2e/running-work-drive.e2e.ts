/**
 * What runs when another database is opened or the app is quit, with a database on a drive
 * that may stop answering, see helpers/hanging-drive.c.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { showOpenDatabase } from './helpers/electron-app'
import {
  becomes,
  isAsked,
  open,
  quit,
  watchQuestion,
  withHangingDrive
} from './helpers/hanging-drive'
import { stubOpenDialog, stubSaveDialog } from './helpers/seeded-app'
import { PASSPHRASE, pickDatabase } from './helpers/two-databases'

test.setTimeout(170_000)

/** Starts to fill the index that these filters need. */
const search = (page: Page): Promise<unknown> =>
  page.evaluate(() =>
    window.api.cohort.getVariants({ limit: 10, offset: 0, inheritance_modes: ['candidate_compound_het'] })
  )

const GAMMA_IS_READY = "cases WHERE name = 'gamma' AND import_status = 'ready'"
const count = (path: string, table: string): unknown => {
  const db = new DatabaseSync(path)
  try {
    return db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n
  } finally {
    db.close()
  }
}

const CSQ =
  '##INFO=<ID=CSQ,Number=.,Type=String,Description="Format: Allele|Consequence|IMPACT|SYMBOL|Feature">'

/** Starts to import `rows` heterozygous variants, by default of one gene, as the case gamma. */
async function startImport(
  app: ElectronApplication,
  page: Page,
  dir: string,
  rows: number,
  geneOf = (_row: number): string => 'PAIR'
): Promise<void> {
  const info = (row: number): string => `CSQ=T|missense_variant|MODERATE|${geneOf(row)}|T_1`
  const lines = Array.from(
    { length: rows },
    (_, i) => `chr1\t${i + 1}\t.\tA\tT\t9\t.\t${info(i)}\tGT\t0/1`
  )
  const vcf = join(dir, 'gamma.vcf')
  const columns = 'CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tgamma'
  writeFileSync(vcf, ['##fileformat=VCFv4.2', CSQ, `#${columns}`, ...lines, ''].join('\n'))
  await stubOpenDialog(app, vcf)
  await page.evaluate(() => window.api.import.selectFile())
  await page.evaluate((file) => {
    void window.api.import.start(file, 'gamma', { genomeBuild: 'GRCh38' })
  }, vcf)
}

const jobs = (page: Page): Promise<string> =>
  page.evaluate(() => window.api.jobs.list().then((all) => JSON.stringify(all)))

/** One that takes some seconds, and is in the middle of it. */
async function startLargeImport(app: ElectronApplication, page: Page, dir: string): Promise<void> {
  await startImport(app, page, dir, 90_000)
  await expect.poll(() => jobs(page)).toContain('"running"')
}

test('another database opens at once while the index of the cohort is filled', async () => {
  await withHangingDrive(async ({ app, page, dir, driveFile, localFile, hang, comeBack }) => {
    await startImport(app, page, dir, 2)
    await expect.poll(() => count(driveFile, GAMMA_IS_READY)).toBe(1)
    hang('writes')
    const found = search(page)
    await page.waitForTimeout(1_500)
    expect(await open(page, localFile)).toMatchObject({ success: true })
    expect(await found).toMatchObject({ total_count: 2 })
    comeBack()

    expect(await open(page, driveFile)).toMatchObject({ success: true })
    expect(await search(page)).toMatchObject({ total_count: 2 })
    await expect.poll(() => count(driveFile, 'compound_het_slots')).toBeGreaterThan(0)
  })
})

test('a database that is being deleted is not opened, and nothing new is created for it', async () => {
  await withHangingDrive(async ({ page, driveFile, localFile, hang, comeBack }) => {
    // The deletion waits for the thread that fills the index of a.db.
    hang('writes')
    void search(page).catch(() => undefined)
    await page.waitForTimeout(1_000)
    const picker = page.getByTestId('database-picker')
    await pickDatabase(page, 'b.db')
    // The thread keeps a.db open, which is waited for a while.
    await expect(picker).toContainText('b.db', { timeout: 15_000 })

    await picker.click()
    const entry = page.locator('.v-list-item').filter({ hasText: driveFile })
    await entry.getByRole('button', { name: 'Delete file from disk' }).click()
    const dialog = page.getByRole('dialog').filter({ hasText: 'Delete Database' })
    await dialog.getByRole('button', { name: 'Delete' }).click()
    await expect(dialog).toContainText('Deleting a.db')
    await expect(dialog.getByRole('progressbar')).toBeVisible()
    await expect(dialog.getByRole('button')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await page.waitForTimeout(1_000)
    await expect(dialog).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('deleting.png') })

    // Such as from a page that was loaded again meanwhile.
    const api = (call: 'open' | 'create'): Promise<unknown> =>
      page.evaluate(([name, file]) => window.api.database[name](file), [call, driveFile] as const)
    const refusal = { userMessage: expect.stringContaining('"a.db" is being deleted') }
    expect(await api('open')).toMatchObject(refusal)
    expect(await api('create')).toMatchObject(refusal)
    expect(existsSync(driveFile)).toBe(true)

    comeBack()
    await expect(dialog).toBeHidden()
    expect(existsSync(driveFile)).toBe(false)
    expect(await page.evaluate(() => window.api.database.info())).toMatchObject({ path: localFile })
    expect(await page.evaluate(() => window.api.cases.list())).toMatchObject([{ name: 'beta' }])
  })
})

test('a drive that dies while the index is filled is lost as soon as any other', async () => {
  await withHangingDrive(async ({ app, page, localFile, hang }) => {
    hang('writes')
    void search(page).catch(() => undefined)
    await page.waitForTimeout(1_000)
    hang()
    const start = Date.now()
    await becomes(page, 'lost')
    expect(Date.now() - start).toBeLessThan(25_000)
    expect(await open(page, localFile)).toMatchObject({ success: true })
    await watchQuestion(app, 0)
    expect(await quit(app)).toBeLessThan(25_000)
  })
})

test('while an import runs, opening another database names it, and quitting asks', async () => {
  await withHangingDrive(async ({ app, page, dir, driveFile, localFile }) => {
    await startLargeImport(app, page, dir)
    const refused = await page.evaluate((file) => window.api.database.open(file), localFile)
    expect(refused).toMatchObject({
      userMessage: expect.stringContaining('Still running: an import')
    })

    await watchQuestion(app, 0)
    const question = isAsked(app)
    await app.evaluate(({ app: electron }) => electron.quit())
    expect(await question).toContain('not finished with an import')

    // The window closes, and with it the app: asked once.
    await watchQuestion(app, 1)
    const output: string[] = []
    app.process().stdout?.on('data', (data) => output.push(String(data)))
    const isOver = new Promise((done) => app.process().once('exit', done))
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await isOver
    expect(output.join('').match(/QUESTION/g)).toHaveLength(1)
    expect(count(driveFile, GAMMA_IS_READY)).toBe(0)
  })
})

const RUNNING = {
  'a deletion of cases': {
    hangs: 'writes',
    start: (page: Page, caseId: number) =>
      page.evaluate((id) => {
        void window.api.cases.startDelete({ mode: 'ids', ids: [id] })
      }, caseId)
  },
  // SQLite has the file in memory, so this cannot be made to hang: it has a gene for each row.
  'an association analysis': {
    hangs: null,
    start: (page: Page, caseId: number) =>
      page.evaluate((id) => {
        void window.api.cohort.runAssociation({
          groupA_ids: [id],
          groupB_ids: [id + 1],
          primary_test: 'logistic_burden',
          weight_scheme: 'uniform',
          covariates: [],
          filters: {}
        })
      }, caseId)
  },
  'an export': {
    hangs: 'renames',
    start: (page: Page) =>
      page.evaluate(() => {
        void window.api.export.cohort({}, { format: 'xlsx' })
      })
  }
} as const

for (const [name, { hangs, start }] of Object.entries(RUNNING)) {
  test(`quitting asks about ${name}, and what is stored stays`, async () => {
    await withHangingDrive(async ({ app, page, dir, caseId, driveFile, hang, comeBack }) => {
      await startImport(app, page, dir, hangs === null ? 90_000 : 2, (row) => `GENE${row}`)
      await expect.poll(() => count(driveFile, GAMMA_IS_READY), { timeout: 60_000 }).toBe(1)
      // The import goes on for a moment, and the question would be about both.
      await expect.poll(() => jobs(page), { timeout: 60_000 }).not.toContain('"running"')
      const target = join(dir, 'drive', 'out.xlsx')
      await stubSaveDialog(app, target)
      await watchQuestion(app, 1)
      const question = isAsked(app)
      if (hangs !== null) hang(hangs)
      await start(page, caseId)
      await expect.poll(() => jobs(page)).toContain('"running"')
      const isOver = quit(app)
      expect(await question).toContain(`not finished with ${name}`)
      expect(await isOver).toBeLessThan(25_000)
      expect(existsSync(target)).toBe(false)
      comeBack()
      expect(count(driveFile, 'cases')).toBe(2)
    })
  })
}

test('the password of an encrypted database can be changed while its index is filled', async () => {
  await withHangingDrive(async ({ app, page, dir, localFile, hang, comeBack }) => {
    const file = join(dir, 'drive', 'c.db')
    const next = `${PASSPHRASE}-next`
    await stubSaveDialog(app, file)
    await page.evaluate(
      async ([path, key]) => {
        await window.api.database.selectSaveLocation('c.db')
        await window.api.database.create(path, key)
      },
      [file, PASSPHRASE] as const
    )
    await showOpenDatabase(page)
    await startImport(app, page, dir, 2)
    await expect
      .poll(() => page.evaluate(() => window.api.cases.list().then((all) => JSON.stringify(all))))
      .toMatch(/"gamma".*"ready"/)

    hang('writes')
    const found = search(page)
    await page.waitForTimeout(1_000)
    const changing = page.evaluate((key) => window.api.database.rekey(key), next)
    expect(await found).toMatchObject({ total_count: 2 })
    comeBack()
    expect(await changing).toMatchObject({ success: true })

    expect(await search(page)).toMatchObject({ total_count: 2 })
    await open(page, localFile)
    expect(await open(page, file, PASSPHRASE)).toMatchObject({ success: false })
    expect(await open(page, file, next)).toMatchObject({ success: true })
    expect(await search(page)).toMatchObject({ total_count: 2 })
  })
})

test('the app quits by itself when the import is done', async () => {
  await withHangingDrive(async ({ app, page, dir, driveFile }) => {
    await startLargeImport(app, page, dir)
    await watchQuestion(app, null)
    const question = isAsked(app)
    const isOver = quit(app)
    await question
    await isOver
    expect(count(driveFile, GAMMA_IS_READY)).toBe(1)
  })
})

test('who only looked around is not asked about a change when the drive is lost', async () => {
  await withHangingDrive(async ({ app, page, hang }) => {
    const output: string[] = []
    app.process().stdout?.on('data', (data) => output.push(String(data)))
    await watchQuestion(app, 1)
    hang()
    await page.locator('.v-data-table tbody tr').first().locator('td').nth(4).click()
    await page.waitForTimeout(500)
    await quit(app)
    expect(output.join('')).not.toContain('QUESTION')
  })
})

test('an export that is cancelled when its file is just moved into place says so', async () => {
  await withHangingDrive(async ({ app, page, dir, localFile, hang, comeBack }) => {
    await open(page, localFile)
    const target = join(dir, 'drive', 'out.xlsx')
    await stubSaveDialog(app, target)
    hang('renames')
    const exported = page.evaluate(() => window.api.export.cohort({}, { format: 'xlsx' }))
    await page.waitForTimeout(3_000)
    await page.evaluate(() => window.api.export.cancel())
    expect(await exported).toMatchObject({
      userMessage: expect.stringContaining('may still be finished')
    })
    expect(existsSync(target)).toBe(false)
    comeBack()
  })
})
