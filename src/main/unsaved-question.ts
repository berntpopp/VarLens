import { BrowserWindow, dialog, type WebContents } from 'electron'

/** How long saves on their way may take before the user is asked. */
const SAVE_LIMIT_MS = 5_000

let requests = 0
/** Windows that are being asked, so that a second click does not ask twice. */
const asking = new Map<BrowserWindow, Promise<boolean>>()
/** They may close without another question. */
const approved = new WeakSet<BrowserWindow>()

/**
 * Before the app or its window ends: the page saves what was typed, see `saveBeforeQuit` in
 * the renderer. While something is not saved, because the drive does not answer, say, the
 * user is asked. Nothing is closed before the answer, so one can go back. False: stay.
 */
export async function mayQuit(): Promise<boolean> {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!(await mayClose(window))) return false
  }
  return true
}

/** Closing the window ends the page, and with it every save that is not on its way yet. */
export function askBeforeClosing(window: BrowserWindow): void {
  window.on('close', (event) => {
    if (approved.has(window)) return
    event.preventDefault()
    // Whoever asks already goes on when it is allowed.
    if (asking.has(window)) return
    void mayClose(window).then((isAllowed) => {
      if (isAllowed && !window.isDestroyed()) window.close()
    })
  })
}

function mayClose(window: BrowserWindow): Promise<boolean> {
  const running = asking.get(window)
  if (running !== undefined) return running
  const answer = ask(window).finally(() => asking.delete(window))
  asking.set(window, answer)
  return answer
}

async function ask(window: BrowserWindow): Promise<boolean> {
  const isSaved = whenSaved(window.webContents)
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooLong = new Promise<'tooLong'>((done) => {
    timer = setTimeout(() => done('tooLong'), SAVE_LIMIT_MS)
  })
  const first = await Promise.race([isSaved, tooLong])
  clearTimeout(timer)
  const isAllowed = first !== 'tooLong' || (await askUser(window, isSaved))
  if (isAllowed) approved.add(window)
  return isAllowed
}

/** Goes away by itself, and allows it, as soon as everything is saved. */
async function askUser(window: BrowserWindow, isSaved: Promise<void>): Promise<boolean> {
  const saved = new AbortController()
  void isSaved.then(() => saved.abort())
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: 'Your last change is not saved yet',
    detail:
      'The drive or server with the database may not answer. Go back to see what is not ' +
      'saved. If you quit now, it may be lost. VarLens quits by itself once it is saved.',
    buttons: ['Back to VarLens', 'Quit anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal: saved.signal
  })
  return response === 1 || saved.signal.aborted
}

/** A page that is not there, or not yet, has nothing to save. */
function whenSaved(page: WebContents): Promise<void> {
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
