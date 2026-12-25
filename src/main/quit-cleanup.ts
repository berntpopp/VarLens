/**
 * Quit-time cleanup: hold the quit until the database has closed (queued writes
 * flushed) and ZIP extractions are removed, bounded so a hung worker cannot
 * block quitting (#552, #562).
 */

import { mainLogger } from './services/MainLogger'

/** The slice of Electron's `app` this module needs (keeps it unit-testable). */
export interface QuitApp {
  on(event: 'before-quit', listener: (event: { preventDefault(): void }) => void): unknown
  quit(): void
}

export const QUIT_CLEANUP_TIMEOUT_MS = 5_000
/** So much longer when a thread still works on a drive, which may only be slow. */
const STUCK_TIMEOUT_MS = 10_000

export interface StuckThreads {
  isAny: () => boolean
  /** Before the second wait: the user is not to look at a window that does nothing. */
  hideWindows: () => void
  /** The process must end although one of its threads never does. */
  endWithoutThem: () => void
}

/**
 * The first `before-quit` is cancelled, and nothing happens if the user does not want to
 * quit after all (`mayQuit`). Else `cleanup` runs, then `app.quit()` is called again; that
 * repeat event (and any other) passes straight through.
 * Also covers electron-updater's quitAndInstall, which spawns the installer
 * first and then calls `app.quit()`.
 */
export function installQuitCleanup(
  app: QuitApp,
  cleanup: () => Promise<void>,
  timeoutMs = QUIT_CLEANUP_TIMEOUT_MS,
  stuck?: StuckThreads,
  mayQuit: () => Promise<boolean> = async () => true
): void {
  let step: 'none' | 'asking' | 'quitting' = 'none'
  app.on('before-quit', (event) => {
    if (step === 'quitting') return
    event.preventDefault()
    if (step === 'asking') return
    step = 'asking'
    void mayQuit()
      .catch((e: unknown) => {
        mainLogger.warn(`Could not ask before quitting: ${String(e)}`, 'app')
        return true
      })
      .then((isAllowed) => {
        step = isAllowed ? 'quitting' : 'none'
        if (isAllowed) finish()
      })
  })

  const finish = (): void => {
    const done = cleanup().catch((e: unknown) => {
      mainLogger.warn(`Quit cleanup failed: ${e instanceof Error ? e.message : String(e)}`, 'app')
    })
    void (async () => {
      const isDone = await isDoneWithin(done, timeoutMs)
      if (!isDone && stuck?.isAny() === true) {
        stuck.hideWindows()
        await isDoneWithin(done, STUCK_TIMEOUT_MS)
      }
      if (stuck?.isAny() === true) stuck.endWithoutThem()
      app.quit()
    })()
  }
}

async function isDoneWithin(done: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      mainLogger.warn(`Quit cleanup did not finish within ${timeoutMs} ms; quitting`, 'app')
      resolve(false)
    }, timeoutMs)
  })
  try {
    return await Promise.race([done.then(() => true), timeout])
  } finally {
    clearTimeout(timer)
  }
}
