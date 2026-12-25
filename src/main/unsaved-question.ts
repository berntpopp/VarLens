import {
  BrowserWindow,
  dialog,
  type InputEvent,
  type MessageBoxOptions,
  type WebContents
} from 'electron'
import { getDatabaseKeyChange } from './database'
import { describeWorkLostAtQuit } from './services/jobs/running-work'

/** How long saves on their way may take before the user is asked. */
const SAVE_LIMIT_MS = 5_000
/** How long keys and clicks on their way when the user answered may still arrive. */
const STRAY_INPUT_MS = 1_000
/** How often to look whether the question is still the right one. */
const LOOK_MS = 250

let requests = 0
interface Question {
  answer: Promise<boolean>
  /** Then it is also about what is running. */
  endsApp: boolean
}
/** By window, or null without one, so that a second click does not ask twice. */
const asking = new Map<BrowserWindow | null, Question>()
/**
 * What the user agreed to lose, and nothing else: running jobs, and windows whose page has
 * an unsaved change. The app may go on for minutes after that, until an update is ready.
 */
let accepted = new Set<unknown>()
/** They were allowed to close just now. */
const closing = new WeakSet<BrowserWindow>()
let isUpdating = false
let isQuitting = false

/**
 * Before the app or its window ends: the page saves what was typed, see `saveBeforeQuit` in
 * the renderer. While something is not saved, because the drive does not answer, say, or an
 * import or the like still runs, the user is asked. Nothing is closed before the answer, so
 * one can go back. False: stay.
 */
export async function mayQuit(): Promise<boolean> {
  const passed = new Set<BrowserWindow | null>()
  for (;;) {
    const windows = BrowserWindow.getAllWindows()
    // On macOS the app goes on without a window, and so does an import. One may be opened
    // while the user is asked.
    const next = windows.length === 0 ? null : windows.find((window) => !passed.has(window))
    if (next === undefined || passed.has(next)) return true
    if (!(await mayClose(next, true))) return false
    passed.add(next)
  }
}

/** For the last step before the app cleans up, after which it cannot stay any more. */
export async function mayQuitNow(): Promise<boolean> {
  isQuitting = await mayQuit()
  return isQuitting
}

/** On macOS an update closes the windows before the app quits. */
export function closesForUpdate(): void {
  isUpdating = true
}

/** The app was allowed to quit and did not: it asks about everything the next time. */
export function staysOpen(): void {
  accepted = new Set()
  isUpdating = false
}

/** Closing the window ends the page, and with it every save that is not on its way yet. */
export function askBeforeClosing(window: BrowserWindow): void {
  window.on('close', (event) => {
    if (isQuitting || closing.delete(window)) return
    event.preventDefault()
    // Whoever asks already goes on when it is allowed.
    if (asking.has(window)) return
    void mayClose(window, isUpdating || process.platform !== 'darwin').then((isAllowed) => {
      if (!isAllowed || window.isDestroyed()) return
      closing.add(window)
      window.close()
    })
  })
}

function mayClose(window: BrowserWindow | null, endsApp: boolean): Promise<boolean> {
  const open = asking.get(window)
  if (open !== undefined) {
    open.endsApp ||= endsApp
    return open.answer
  }
  const question: Question = { answer: Promise.resolve(false), endsApp }
  question.answer = ask(window, question).finally(() => asking.delete(window))
  asking.set(window, question)
  return question.answer
}

interface Reason {
  what: string
  detail: string
  parts: unknown[]
}

const NOT_SAVED = {
  what: 'Your last change is not saved yet',
  detail:
    'The drive or server with the database may not answer. Go back to see what is not ' +
    'saved. If you quit now, it may be lost.'
}

function runningWork(): Reason[] {
  return describeWorkLostAtQuit(getDatabaseKeyChange()).map(({ name, atQuit, parts }) => ({
    what: `VarLens is not finished with ${name}`,
    detail: `If you quit now, ${atQuit}`,
    parts
  }))
}

async function ask(window: BrowserWindow | null, question: Question): Promise<boolean> {
  let isSaved = window === null
  const saving = whenSaved(window?.webContents).then(() => void (isSaved = true))
  const reasons = (): Reason[] =>
    [
      ...(isSaved ? [] : [{ ...NOT_SAVED, parts: [window] }]),
      ...(question.endsApp ? runningWork() : [])
    ].filter(({ parts }) => !parts.every((part) => accepted.has(part)))
  if (!accepted.has(window)) await withLimit(saving)
  for (let open = reasons(); open.length > 0; open = reasons()) {
    const answer = await askUser(window, open, reasons)
    if (answer === 'back') {
      staysOpen()
      return false
    }
    if (answer !== 'quit') continue
    const named = new Set(open.map(({ what }) => what))
    const agreed = reasons().filter(({ what }) => named.has(what))
    for (const part of agreed.flatMap(({ parts }) => parts)) accepted.add(part)
    if (window !== null && accepted.has(window)) forgetAtNextInput(window)
  }
  return true
}

/** The user goes on working in the window: what is unsaved from here on may be something new. */
function forgetAtNextInput(window: BrowserWindow): void {
  const { webContents } = window
  const answeredAt = Date.now()
  const onInput = (_event: unknown, { type }: InputEvent): void => {
    if (!/Down|char|Start|Tap/.test(type) || Date.now() - answeredAt < STRAY_INPUT_MS) return
    accepted.delete(window)
    webContents.off('input-event', onInput)
  }
  webContents.on('input-event', onInput)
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
