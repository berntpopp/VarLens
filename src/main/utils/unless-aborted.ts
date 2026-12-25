const ignore = (): void => undefined

/**
 * `work`, but not waited for any longer once the user cancels. It goes on by itself, since
 * a system call cannot be stopped; what it brings then goes to `dropLate`.
 */
export function unlessAborted<T>(
  signal: AbortSignal,
  work: Promise<T>,
  dropLate: (result: T) => void = ignore
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abandon = (): void => {
      work.then(dropLate, ignore)
      reject(signal.reason as Error)
    }
    if (signal.aborted) return abandon()
    signal.addEventListener('abort', abandon, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abandon))
  })
}
