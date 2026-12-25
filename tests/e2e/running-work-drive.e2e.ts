/**
 * What runs when another database is opened or the app is quit, with a database on a drive
 * that may stop answering, see helpers/hanging-drive.c.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  becomes,
  isAsked,
  open,
  quit,
  watchQuestion,
  withHangingDrive
} from './helpers/hanging-drive'
import { stubOpenDialog, stubSaveDialog } from './helpers/seeded-app'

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

/** Starts to import `rows` heterozygous variants of one gene as the case gamma. */
async function startImport(
  app: ElectronApplication,
  page: Page,
  dir: string,
  rows: number
): Promise<void> {
  const info = 'CSQ=T|missense_variant|MODERATE|PAIR|T_PAIR'
  const lines = Array.from(
    { length: rows },
    (_, i) => `chr1\t${i + 1}\t.\tA\tT\t9\t.\t${info}\tGT\t0/1`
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

/** One that takes some seconds, and is in the middle of it. */
async function startLargeImport(app: ElectronApplication, page: Page, dir: string): Promise<void> {
  await startImport(app, page, dir, 90_000)
  await expect
    .poll(() => page.evaluate(() => window.api.jobs.list().then((jobs) => JSON.stringify(jobs))))
    .toContain('"running"')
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
