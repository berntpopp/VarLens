/**
 * The real app with a database on a drive that stops answering on demand and comes back on
 * demand (hanging-drive.c, Linux). alpha is a case in `drive/a.db`, beta one with the same id
 * in `local/b.db`, on a drive that always answers.
 */
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dismissDisclaimerIfPresent,
  resolveAppPath,
  showOpenDatabase,
  waitForAppShell
} from './electron-app'
import { selectCaseByName } from './perf-fixture'
import { launchSeededApp, stubOpenDialog } from './seeded-app'
import { importCase } from './two-databases'

const MODES = { all: '1', reads: '2', writes: '3', slow: '4', renames: '5' }

/** A folder whose files can be made to hang, for apps that are launched with it. */
export interface SimulatedDrive {
  dir: string
  driveFile: string
  localFile: string
  launch: <T>(start: () => Promise<T>) => Promise<T>
  /**
   * `reads`: only those, as long as the computer remembers the names of the files. `writes`:
   * only those, and so `renames`. `slow`: it answers everything, but only after 200 ms.
   */
  hang: (what?: keyof typeof MODES) => void
  comeBack: () => void
  /** What the main thread of `app` does with files on the drive from now on. */
  watchMain: (app: ElectronApplication) => () => string[]
}

export interface HangingDrive extends SimulatedDrive {
  app: ElectronApplication
  page: Page
  /** The same id in both databases. */
  caseId: number
}

let library: string | null = null

function buildLibrary(): string {
  if (library === null) {
    library = join(mkdtempSync(join(tmpdir(), 'varlens-hang-')), 'hanging-drive.so')
    const source = resolveAppPath('tests/e2e/helpers/hanging-drive.c')
    execFileSync('gcc', ['-shared', '-fPIC', '-O1', '-o', library, source, '-ldl'])
  }
  return library
}

export function simulateDrive(): SimulatedDrive {
  test.skip(process.platform !== 'linux', 'the drive is simulated with LD_PRELOAD')
  const dir = mkdtempSync(join(tmpdir(), 'varlens-drive-'))
  for (const name of ['drive', 'local']) mkdirSync(join(dir, name))
  const control = join(dir, 'control')
  const log = join(dir, 'main.log')
  writeFileSync(control, '00')
  writeFileSync(log, '')
  const state = { hangs: '0', watched: '0' }
  const set = (change: Partial<typeof state>): void => {
    Object.assign(state, change)
    writeFileSync(control, state.hangs + state.watched, { flag: 'r+' })
  }
  const env = {
    LD_PRELOAD: buildLibrary(),
    DRIVE_DIR: join(dir, 'drive'),
    DRIVE_CONTROL: control,
    DRIVE_LOG: log
  }
  return {
    dir,
    driveFile: join(dir, 'drive', 'a.db'),
    localFile: join(dir, 'local', 'b.db'),
    launch: async (start) => {
      Object.assign(process.env, env)
      try {
        return await start()
      } finally {
        for (const name of Object.keys(env)) delete process.env[name]
      }
    },
    hang: (what = 'all') => set({ hangs: MODES[what] }),
    comeBack: () => set({ hangs: '0' }),
    watchMain: (app) => {
      const { pid } = app.process()
      const start = readFileSync(log, 'utf8').length
      set({ watched: '1' })
      return () =>
        readFileSync(log, 'utf8')
          .slice(start)
          .split('\n')
          .filter((line) => line.startsWith(`${pid} `))
          .map((line) => line.slice(line.indexOf(' ') + 1).replaceAll(dir, ''))
    }
  }
}

/** Ends the app without waiting for a drive that is still away. */
export async function endApp(app: ElectronApplication): Promise<void> {
  // It throws when the app has ended already. Nobody answers a question about a lost save.
  await app
    .evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
    })
    .catch(() => undefined)
  await Promise.resolve()
    .then(() => app.close())
    .catch(() => undefined)
}

/** Resolves with how long the app took to end. */
export async function quit(app: ElectronApplication): Promise<number> {
  const start = Date.now()
  const isOver = new Promise((resolve) => app.process().once('exit', resolve))
  await app.evaluate(({ app: electron }) => electron.quit()).catch(() => undefined)
  await isOver
  return Date.now() - start
}

/** a.db is open, with alpha shown. */
export async function withHangingDrive(
  run: (drive: HangingDrive) => Promise<void>
): Promise<void> {
  const drive = simulateDrive()
  const app = await drive.launch(() => launchSeededApp('database'))
  try {
    const page = await app.firstWindow()
    let caseId = 0
    for (const [path, caseName] of [
      [drive.localFile, 'beta'],
      [drive.driveFile, 'alpha']
    ] as const) {
      await openNewDatabase(app, page, path)
      caseId = await importCase(app, page, caseName)
    }
    await page.reload()
    await waitForAppShell(page)
    await dismissDisclaimerIfPresent(page)
    await selectCaseByName(page, 'alpha')
    await page.locator('.v-data-table tbody tr').first().waitFor()
    await run({ ...drive, app, page, caseId })
  } finally {
    drive.comeBack()
    await endApp(app)
    rmSync(drive.dir, { recursive: true, force: true })
  }
}

/** Not encrypted, so that it opens without a question. */
export async function openNewDatabase(
  app: ElectronApplication,
  page: Page,
  path: string
): Promise<void> {
  writeFileSync(path, '')
  await stubOpenDialog(app, path)
  await page.evaluate(() => window.api.database.selectFile())
  const answer = await page.evaluate((file) => window.api.database.open(file), path)
  expect(answer).toMatchObject({ success: true })
  await showOpenDatabase(page)
}

/** Asks main something every 100 ms; the longest it took to answer so far, in ms. */
export function measureMain(app: ElectronApplication): () => number {
  let longest = 0
  let asked = 0
  const ask = async (): Promise<void> => {
    asked = Date.now()
    await app.evaluate(() => 1)
    longest = Math.max(longest, Date.now() - asked)
    asked = 0
    setTimeout(() => void ask().catch(() => undefined), 100)
  }
  void ask().catch(() => undefined)
  return () => Math.max(longest, asked === 0 ? 0 : Date.now() - asked)
}

export type State = 'answers' | 'slow' | 'lost'

export const stateOf = (page: Page): Promise<State> =>
  page.evaluate(async () => {
    const info = await window.api.database.info()
    return info !== null && 'drive' in info && info.drive !== undefined ? info.drive : 'answers'
  })
export const becomes = (page: Page, state: State): Promise<void> =>
  expect.poll(() => stateOf(page), { timeout: 60_000 }).toBe(state)

/** Opens a database without the page, and then shows it. */
export async function open(page: Page, path: string, password?: string): Promise<unknown> {
  const answer = await page.evaluate(
    ([file, key]) => window.api.database.open(file as string, key),
    [path, password]
  )
  await showOpenDatabase(page)
  return answer
}

/** The question at quit; the real one is a dialog of the operating system. */
export async function watchQuestion(app: ElectronApplication, answer: number | null): Promise<void> {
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
export const isAsked = (app: ElectronApplication): Promise<string> =>
  new Promise((done) => {
    app.process().stdout?.on('data', (data) => {
      if (String(data).includes('QUESTION')) done(String(data))
    })
  })
