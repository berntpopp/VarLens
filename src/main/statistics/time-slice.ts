/** Longest stretch of per-gene work before other requests get a turn. */
export const DEFAULT_SLICE_MS = 10

export interface TimeSlice {
  /** True once the current stretch has lasted `sliceMs`. */
  due: () => boolean
  /** Let the event loop handle everything that is waiting, then start a new stretch. */
  yield: () => Promise<void>
}

/** Cooperative scheduling by elapsed time: gene sizes differ too much to count genes. */
export function createTimeSlice(sliceMs = DEFAULT_SLICE_MS): TimeSlice {
  let startedAt = performance.now()
  return {
    due: () => performance.now() - startedAt >= sliceMs,
    yield: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      startedAt = performance.now()
    }
  }
}
