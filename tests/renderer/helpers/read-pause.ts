import { vi } from 'vitest'
import { READ_PAUSE_MS } from '../../../src/renderer/src/composables/useReadPause'

/** The buttons of a conflict notice work only once it could be read. */
export const untilRead = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, READ_PAUSE_MS + 50))

const now = performance.now.bind(performance)
let passed = 0
/** What is shown now has been there for `ms` longer; timers do not notice. */
export function letPass(ms: number): void {
  passed += ms
  vi.spyOn(performance, 'now').mockImplementation(() => now() + passed)
}
