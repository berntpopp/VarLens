import type { ExpectedValues } from '../../../shared/types/expected-values'
import type { TranscriptInsertRow } from '../../../shared/types/transcript'
import { wrapHandler } from '../errorHandler'
import { safeEmit } from '../utils/safeEmit'
import type { HandlerDependencies } from '../types'
import { createTranscriptsHandlers, type TranscriptsHandlers } from './transcripts-logic'

/**
 * Transcript IPC handlers (spec §4.1, Limin L1).
 *
 * Mounts the shared transcripts handler factory onto Electron ipcMain.
 * Channels: transcripts:list, transcripts:switch, transcripts:insertAndSwitch
 */
export function registerTranscriptHandlers({
  ipcMain,
  getDbManager
}: Pick<HandlerDependencies, 'ipcMain' | 'getDbManager'> & Partial<HandlerDependencies>): void {
  const getHandlers = (): TranscriptsHandlers =>
    createTranscriptsHandlers(
      { getSession: () => getDbManager().getCurrentSession() },
      {
        // The running import says "current again" once it has rebuilt
        // (cohort-summary-case-add.ts `finish`, batch/single-file settle).
        onCohortSummaryStale: () => safeEmit('cohort:summaryRebuilt', { is_stale: true })
      }
    )

  ipcMain.handle('transcripts:list', async (_event, variantId: unknown) => {
    return wrapHandler(() => getHandlers().list(variantId as number))
  })

  ipcMain.handle(
    'transcripts:switch',
    async (_event, variantId: unknown, transcriptId: unknown, expected: unknown) => {
      return wrapHandler(() =>
        getHandlers().switch(
          variantId as number,
          transcriptId as string,
          expected as ExpectedValues
        )
      )
    }
  )

  ipcMain.handle(
    'transcripts:insertAndSwitch',
    async (_event, variantId: unknown, transcript: unknown, expected: unknown) => {
      return wrapHandler(() =>
        getHandlers().insertAndSwitch(
          variantId as number,
          transcript as TranscriptInsertRow,
          expected as ExpectedValues
        )
      )
    }
  )
}
