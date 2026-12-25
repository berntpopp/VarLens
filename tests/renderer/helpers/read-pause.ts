import { READ_PAUSE_MS } from '../../../src/renderer/src/composables/useReadPause'

/** The buttons of a conflict notice work only once it could be read. */
export const untilRead = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, READ_PAUSE_MS + 50))
