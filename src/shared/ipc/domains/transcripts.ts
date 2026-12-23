import type { TranscriptAnnotation, TranscriptInsertRow } from '../../types/transcript'
import type { IpcResult } from '../../types/errors'

export interface TranscriptSwitchResult {
  success: boolean
  /** Postgres: the case of the variant, to announce the change. */
  caseId?: number
}

export interface TranscriptsDomainContract {
  list: (variantId: number) => Promise<IpcResult<TranscriptAnnotation[]>>
  switch: (variantId: number, transcriptId: string) => Promise<IpcResult<TranscriptSwitchResult>>
  insertAndSwitch: (
    variantId: number,
    transcript: TranscriptInsertRow
  ) => Promise<IpcResult<TranscriptSwitchResult>>
}
