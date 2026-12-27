/**
 * Threads that wait for a drive that may not answer. Nothing can end them, and Electron
 * waits for every thread when it quits: `isAnyThreadStuck` says when it must not.
 */
let stuck = 0

/** Until the returned function is called, one thread counts as one that may hang. */
export function keepAsStuck(): () => void {
  stuck++
  let isOver = false
  return () => {
    if (!isOver) stuck--
    isOver = true
  }
}

/**
 * Ends a thread without waiting for it; it is gone at once unless it hangs. Resolves when
 * it is gone, and never rejects.
 */
export function leaveBehind(worker: { terminate: () => Promise<unknown> }): Promise<void> {
  const isGone = keepAsStuck()
  return worker.terminate().then(isGone, isGone)
}

export const isAnyThreadStuck = (): boolean => stuck > 0
