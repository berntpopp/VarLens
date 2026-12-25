import { BrowserWindow, dialog, type MessageBoxOptions, type WebContents } from 'electron'
import { isDatabaseKeyChanging } from './database'
import { describeWorkLostAtQuit } from './services/jobs/running-work'

/** How long saves on their way may take before the user is asked. */
const SAVE_LIMIT_MS = 5_000
/** How often to look whether the question is still the right one. */
const LOOK_MS = 250

let requests = 0
/** Windows that are being asked, so that a second click does not ask twice. */
const asking = new Map<BrowserWindow, Promise<boolean>>()
/** They may close without another question. */
let approved = new WeakSet<BrowserWindow>()
/** The app may end, also when its windows are closed by then. */
let isApproved = false
let isQuitting = false

/**
 * Before the app or its window ends: the page saves what was typed, see `saveBeforeQuit` in
 * the renderer. While something is not saved, because the drive does not answer, say, or an
 * import or the like still runs, the user is asked. Nothing is closed before the answer, so
 * one can go back. False: stay.
 */
export async function mayQuit(): Promise<boolean> {
  const windows = BrowserWindow.getAllWindows()
  // On macOS the app goes on without a window, and so does an import.
  if (windows.length === 0) return isApproved || ask(null)
  for (const window of windows) {
    if (await mayClose(window)) continue
    staysOpen()
    return false
  }
  return true
}

/** For the last step before the app cleans up, after which it cannot stay any more. */
export async function mayQuitNow(): Promise<boolean> {
  isQuitting = await mayQuit()
  return isQuitting
}

/** The app was allowed to quit and did not: it asks again the next time. */
export function staysOpen(): void {
  if (isQuitting) return
  approved = new WeakSet()
  isApproved = false
}

/** Closing the window ends the page, and with it every save that is not on its way yet. */
export function askBeforeClosing(window: BrowserWindow): void {
  window.on('close', (event) => {
    if (approved.has(window)) return
    event.preventDefault()
    // Whoever asks already goes on when it is allowed.
    if (asking.has(window)) return
    void mayClose(window, process.platform !== 'darwin').then((isAllowed) => {
      if (isAllowed && !window.isDestroyed()) window.close()
    })
  })
}

function mayClose(window: BrowserWindow, endsApp = true): Promise<boolean> {
  if (approved.has(window)) return Promise.resolve(true)
  const running = asking.get(window)
  if (running !== undefined) return running
  const answer = ask(window, endsApp).finally(() => asking.delete(window))
  asking.set(window, answer)
  return answer
}

interface Reason {
  what: string
  detail: string
}

const NOT_SAVED: Reason = {
  what: 'Your last change is not saved yet',
  detail:
    'The drive or server with the database may not answer. Go back to see what is not ' +
    'saved. If you quit now, it may be lost.'
}

function runningWork(): Reason[] {
  return describeWorkLostAtQuit(isDatabaseKeyChanging()).map(({ name, atQuit }) => ({
    what: `VarLens is not finished with ${name}`,
    detail: `If you quit now, ${atQuit}`
  }))
}

async function ask(window: BrowserWindow | null, endsApp = true): Promise<boolean> {
  let isSaved = window === null
  const saving = whenSaved(window?.webContents).then(() => void (isSaved = true))
  const reasons = (): Reason[] => [
    ...(isSaved ? [] : [NOT_SAVED]),
    ...(endsApp ? runningWork() : [])
  ]
  await withLimit(saving)
  for (let open = reasons(); open.length > 0; open = reasons()) {
    const answer = await askUser(window, open, reasons)
    if (answer === 'back') return false
    if (answer === 'quit') break
  }
  if (window !== null) approved.add(window)
  isApproved = endsApp
  return true
}

async function withLimit(saving: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooLong = new Promise<void>((done) => {
    timer = setTimeout(done, SAVE_LIMIT_MS)
  })
  await Promise.race([saving, tooLong])
  clearTimeout(timer)
}

/** Goes away by itself as soon as `open` is not what is open any more. */
async function askUser(
  window: BrowserWindow | null,
  open: Reason[],
  reasons: () => Reason[]
): Promise<'back' | 'quit' | 'changed'> {
  const text = (list: Reason[]): string => list.map(({ what }) => what).join()
  const changed = new AbortController()
  const timer = setInterval(() => {
    if (text(reasons()) !== text(open)) changed.abort()
  }, LOOK_MS)
  const details = open.map(({ what, detail }) => (open.length > 1 ? `${what}. ${detail}` : detail))
  try {
    const options: MessageBoxOptions = {
      type: 'warning',
      message: open.length > 1 ? 'VarLens is not finished yet' : open[0].what,
      detail: [...details, 'As soon as nothing is left to do, VarLens quits by itself.'].join(
        '\n\n'
      ),
      buttons: ['Back to VarLens', 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: changed.signal
    }
    const { response } = await (window === null
      ? dialog.showMessageBox(options)
      : dialog.showMessageBox(window, options))
    if (response === 1) return 'quit'
    return changed.signal.aborted ? 'changed' : 'back'
  } finally {
    clearInterval(timer)
  }
}

/** A page that is not there, or not yet, has nothing to save. */
function whenSaved(page: WebContents | undefined): Promise<void> {
  if (page === undefined) return Promise.resolve()
  if (page.isDestroyed() || page.isCrashed() || page.isLoadingMainFrame()) return Promise.resolve()
  const request = ++requests
  return new Promise((done) => {
    const onAnswer = (_event: unknown, answered: number): void => {
      if (answered === request) finish()
    }
    const finish = (): void => {
      page.off('render-process-gone', finish)
      page.off('destroyed', finish)
      if (!page.isDestroyed()) page.ipc.off('database:savedForQuit', onAnswer)
      done()
    }
    page.ipc.on('database:savedForQuit', onAnswer)
    page.once('render-process-gone', finish)
    page.once('destroyed', finish)
    page.send('database:saveForQuit', request)
  })
}
