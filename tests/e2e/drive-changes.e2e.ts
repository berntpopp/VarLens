/**
 * Changes on a drive that stops answering, see helpers/hanging-drive.c: each is stored, or the
 * user learns that it is not; what was reported as failed is not done later; and an older
 * change never comes after a newer one.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { showOpenDatabase } from './helpers/electron-app'
import { quit, withHangingDrive, type HangingDrive } from './helpers/hanging-drive'
import { stubOpenDialog, stubSaveDialog } from './helpers/seeded-app'
import { PASSPHRASE } from './helpers/two-databases'

test.setTimeout(170_000)

type State = 'answers' | 'slow' | 'lost'

const stateOf = (page: Page): Promise<State> =>
  page.evaluate(async () => {
    const info = await window.api.database.info()
    return info !== null && 'drive' in info && info.drive !== undefined ? info.drive : 'answers'
  })
const becomes = (page: Page, state: State): Promise<void> =>
  expect.poll(() => stateOf(page), { timeout: 60_000 }).toBe(state)

/** Opens a database without the page, and then shows it. */
async function open(page: Page, path: string, password?: string): Promise<unknown> {
  const answer = await page.evaluate(
    ([file, key]) => window.api.database.open(file as string, key),
    [path, password]
  )
  await showOpenDatabase(page)
  return answer
}

/** Types a comment for the first variant, and leaves the field. */
async function saveComment(page: Page, text: string, beforeItIsSent: () => void): Promise<void> {
  await page.locator('.v-data-table tbody tr').first().locator('td').nth(4).click()
  await page
    .locator('.comment-block')
    .filter({ hasText: 'Global Comment' })
    .locator('.editable-text')
    .click()
  await page.keyboard.type(text)
  beforeItIsSent()
  await page.keyboard.press('Tab')
}

/** What is in the file once nobody has it open. */
function inFile(path: string, sql: string): unknown[] {
  const db = new DatabaseSync(path)
  try {
    return db.prepare(sql).all().map((row) => Object.values(row)[0])
  } finally {
    db.close()
  }
}
const COMMENTS = 'SELECT global_comment FROM variant_annotations'

const contents = (page: Page, caseId: number): Promise<string[]> =>
  page.evaluate(async (id) => {
    const comments = await window.api.caseComments.list(id)
    if ('code' in comments) throw new Error(comments.message)
    return comments.map(({ content }) => content)
  }, caseId)

test('a save on a drive that pauses is stored although the app is quit meanwhile', async () => {
  await withHangingDrive(async ({ app, page, driveFile, hang, comeBack }) => {
    await saveComment(page, 'typed text', hang)
    await becomes(page, 'slow')
    setTimeout(comeBack, 1_500)
    await quit(app)
    expect(inFile(driveFile, COMMENTS)).toEqual(['typed text'])
  })
})

/** The question at quit; the real one is a dialog of the operating system. */
async function watchQuestion(app: ElectronApplication, answer: number | null): Promise<void> {
  await app.evaluate(({ dialog }, button) => {
    dialog.showMessageBox = ((_window: unknown, options: Electron.MessageBoxOptions) => {
      process.stdout.write(`QUESTION ${options.message}\n`)
      return new Promise((done) => {
        const response = button ?? options.cancelId ?? 0
        if (button !== null) done({ response, checkboxChecked: false })
        options.signal?.addEventListener('abort', () => done({ response, checkboxChecked: false }))
      })
    }) as unknown as typeof dialog.showMessageBox
  }, answer)
}
const isAsked = (app: ElectronApplication): Promise<string> =>
  new Promise((done) => {
    app.process().stdout?.on('data', (data) => {
      if (String(data).includes('QUESTION')) done(String(data))
    })
  })

test('at quit the user is asked about a save on its way, until it is stored', async () => {
  await withHangingDrive(async ({ app, page, driveFile, hang, comeBack }) => {
    await saveComment(page, 'typed text', hang)
    await watchQuestion(app, null)
    const question = isAsked(app)
    const isOver = quit(app)
    expect(await question).toContain('not saved yet')
    comeBack()
    expect(await isOver).toBeLessThan(30_000)
    expect(inFile(driveFile, COMMENTS)).toEqual(['typed text'])
  })
})

test('at quit the user can go back to what a lost drive did not take, or give it up', async () => {
  await withHangingDrive(async ({ app, page, driveFile, hang, comeBack }) => {
    await saveComment(page, 'typed text', hang)
    await becomes(page, 'lost')
    await watchQuestion(app, 0)
    const question = isAsked(app)
    // As with the button of the window.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await question
    comeBack()
    await becomes(page, 'answers')
    const field = page.locator('.comment-block textarea').first()
    await expect(field).toHaveValue('typed text')
    await field.click()
    await page.keyboard.press('Tab')
    await expect(field).toHaveCount(0)

    await saveComment(page, ' and more', () => hang())
    await watchQuestion(app, 1)
    expect(await quit(app)).toBeLessThan(40_000)
    comeBack()
    expect(inFile(driveFile, COMMENTS)[0]).toContain('typed text')
  })
})

test('a file whose deletion was reported as failed is not deleted later', async () => {
  await withHangingDrive(async ({ page, driveFile, localFile, hang, comeBack }) => {
    await open(page, localFile)
    const remove = (): Promise<unknown> =>
      page.evaluate((file) => window.api.database.deleteFile(file), driveFile)
    for (let wait = 0; wait < 12 && existsSync(driveFile); wait++) {
      const removed = remove()
      await page.waitForTimeout(wait)
      hang()
      const answer = JSON.stringify(await removed)
      comeBack()
      await page.waitForTimeout(500)
      if (!existsSync(driveFile)) expect(answer).toMatch(/"success":true|may still be finished/)
    }
    if (existsSync(driveFile)) expect(await remove()).toEqual({ success: true })
    expect(existsSync(driveFile)).toBe(false)
  })
})

test('while an import runs, a lost drive can be left at the first attempt', async () => {
  await withHangingDrive(async ({ app, page, dir, localFile, hang }) => {
    const lines = Array.from({ length: 60_000 }, (_, i) => `chr1\t${i + 1}\t.\tA\tT\t9\t.\t.\tGT\t0/1`)
    const vcf = join(dir, 'big.vcf')
    const columns = 'CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tgamma'
    writeFileSync(vcf, ['##fileformat=VCFv4.2', `#${columns}`, ...lines, ''].join('\n'))
    await stubOpenDialog(app, vcf)
    await page.evaluate(() => window.api.import.selectFile())
    const imported = page.evaluate(
      (file) => window.api.import.start(file, 'gamma', { genomeBuild: 'GRCh38' }),
      vcf
    )
    // In the middle of it.
    await page.waitForTimeout(1_200)
    hang()
    await becomes(page, 'lost')
    expect(await open(page, localFile)).toMatchObject({ success: true })
    expect(await imported).toHaveProperty('message')
  })
})

test('many attempts on a dead drive do not lock out a healthy one', async () => {
  await withHangingDrive(async ({ page, driveFile, localFile, hang }) => {
    await open(page, localFile)
    hang()
    for (let i = 0; i < 18; i++) {
      void page.evaluate((file) => window.api.database.open(file), driveFile).catch(() => undefined)
      await page.waitForTimeout(200)
      await page.evaluate(() => window.api.database.cancelSwitch())
    }
    expect(await open(page, localFile)).toMatchObject({ success: true })
  })
})

test('an encryption that failed leaves no recovery file behind when the drive is back', async () => {
  await withHangingDrive(async ({ page, driveFile, hang, comeBack }) => {
    const encrypting = page.evaluate(
      (recoveryPassphrase) =>
        window.api.database.migrateToEncrypted({ consent: true, recoveryPassphrase }),
      PASSPHRASE
    )
    // It asks first whether the drive answers, and then writes that file.
    await page.waitForTimeout(8)
    hang('writes')
    expect(await encrypting).toHaveProperty('message')
    comeBack()
    await page.waitForTimeout(2_000)
    expect(readdirSync(dirname(driveFile)).filter((name) => name.includes('recovery'))).toEqual([])
    expect(await open(page, driveFile)).toMatchObject({ success: true, info: { encrypted: false } })
  })
})

const createNote = (page: Page, caseId: number, text: string): Promise<unknown> =>
  page.evaluate(
    ([id, content]) => window.api.caseComments.create(id as number, 'Clinical Note', `${content}`),
    [caseId, text] as const
  )
const updateNote = (page: Page, id: number, text: string): Promise<unknown> =>
  page.evaluate(
    ([note, content]) => window.api.caseComments.update(note as number, `${content}`),
    [id, text] as const
  )

/** Tries until the drive takes it, as a user would. */
async function insist(save: () => Promise<unknown>): Promise<void> {
  await expect.poll(async () => 'id' in ((await save()) as object), { timeout: 60_000 }).toBe(true)
}

for (const isReopened of [false, true]) {
  const how = isReopened ? 'after the file was opened again' : 'after the drive is back'
  for (const hangs of ['all', 'writes'] as const) {
    const where = hangs === 'all' ? 'before it is stored' : 'while it is stored'
    test(`a save that hung ${where} never comes after a newer one, ${how}`, async () => {
      await withHangingDrive(async (drive) => overtake(drive, hangs, isReopened))
    })
  }
}

async function overtake(
  { page, caseId, driveFile, localFile, hang, comeBack }: HangingDrive,
  hangs: 'all' | 'writes',
  isReopened: boolean
): Promise<void> {
  const { id } = (await createNote(page, caseId, 'first')) as { id: number }
  hang(hangs)
  const older = updateNote(page, id, 'older')
  const alsoOlder = createNote(page, caseId, 'also older')
  await page.waitForTimeout(500)
  hang('all')
  await becomes(page, 'lost')
  if (isReopened) await open(page, localFile)
  // Everything answers again but the write that hung.
  hang(hangs === 'all' ? 'slow' : 'writes')
  if (isReopened) {
    const opening = open(page, driveFile)
    if (hangs === 'writes') {
      // Its thread is in the middle of storing it: the file stays closed until that is over.
      expect(await Promise.race([opening, page.waitForTimeout(8_000)])).toBeUndefined()
      comeBack()
    }
    expect(await opening).toMatchObject({ success: true })
  } else if (hangs === 'writes') {
    await page.waitForTimeout(8_000)
    expect(await stateOf(page)).toBe('lost')
  }
  comeBack()
  await becomes(page, 'answers')
  await insist(() => updateNote(page, id, 'newer'))
  await page.waitForTimeout(1_500)
  // The older one is stored if and only if it was confirmed or nobody could know.
  const answers = [await older, await alsoOlder].map((answer) => JSON.stringify(answer))
  const stored = await contents(page, caseId)
  expect(stored).toContain('newer')
  expect(stored).not.toContain('older')
  expect(stored.filter((text) => text === 'also older')).toHaveLength(
    answers[1].includes('"id"') ? 1 : 0
  )
}

for (const wait of [15, 110, 220]) {
  test(`a password change cut off after ${wait} ms leaves a database that one password opens`, async () => {
    await withHangingDrive(async ({ app, page, dir, localFile, hang, comeBack }) => {
      const file = join(dir, 'drive', 'c.db')
      const next = `${PASSPHRASE}-next`
      await stubSaveDialog(app, file)
      const created = await page.evaluate(
        async ([path, key]) => {
          await window.api.database.selectSaveLocation('c.db')
          return window.api.database.create(path, key)
        },
        [file, PASSPHRASE] as const
      )
      expect(created).toMatchObject({ success: true })
      await showOpenDatabase(page)
      await page.evaluate(() => window.api.caseMetadata.createCohort('before'))

      const changing = page.evaluate((key) => window.api.database.rekey(key), next)
      await page.waitForTimeout(wait)
      hang()
      const isChanged = JSON.stringify(await changing).includes('"success":true')
      expect(await open(page, localFile)).toMatchObject({ success: true })
      comeBack()

      const isOld = JSON.stringify(await open(page, file, PASSPHRASE)).includes('"success":true')
      if (!isOld) expect(await open(page, file, next)).toMatchObject({ success: true })
      if (isChanged) expect(isOld).toBe(false)
      const cohorts = await page.evaluate(() => window.api.caseMetadata.listCohorts())
      expect(JSON.stringify(cohorts)).toContain('before')
      await open(page, localFile)
      const left = readdirSync(dirname(file)).filter((name) => name.includes('rekey'))
      expect(left).toEqual([])
    })
  })
}

test('a drive that is slow but healthy is not taken for a lost one', async () => {
  await withHangingDrive(async ({ page, driveFile, localFile, hang }) => {
    await open(page, localFile)
    await page.evaluate(() => {
      const states: string[] = []
      window.api.database.onDriveState((state) => states.push(state))
      Object.assign(window, { states })
    })
    hang('slow')
    // Some 240 operations with 200 ms each.
    expect(await open(page, driveFile)).toMatchObject({ success: true })
    expect(await page.evaluate(() => Reflect.get(window, 'states'))).toEqual([])
    expect(await stateOf(page)).toBe('answers')
  })
})
