import type { EncodedWorkerError } from '../database/worker-error-codec'
import type { StorageWriteTask } from '../storage/write-executor'
import type { AuthWriteOp } from '../services/auth/auth-writes'
import type { SessionWrite, SessionWriteArgs } from '../database/session-writes'
import type { RequestActor } from '../security/request-context'
import type { ChangeGate } from '../services/drive/change-gate'

/** Data the write worker needs to open its connection. */
export interface WriteWorkerData {
  dbPath: string
  encryptionKey?: string
  /** Asked before each commit of a change of the user, see `change-gate.ts`. */
  gate: ChangeGate
}

/** The import of a region file reads that file first, and it only adds rows. */
export const isCommitGated = (request: WriteWorkerRequest): boolean =>
  'auth' in request || ('task' in request && request.task.type !== 'region-files:importBed')

/** Main → write worker: a storage write task (with optional authenticated actor), a desktop auth write, or a write of session-writes.ts. */
export type WriteWorkerRequest =
  | { id: number; task: StorageWriteTask; actor?: RequestActor }
  | { id: number; auth: AuthWriteOp }
  | { id: number; write: SessionWrite; args: SessionWriteArgs<SessionWrite> }

/** Write worker → main. */
export type WriteWorkerResponse =
  { id: number; ok: true; result: unknown } | { id: number; ok: false; error: EncodedWorkerError }
