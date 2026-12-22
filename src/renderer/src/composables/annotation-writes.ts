/**
 * The one way a stored annotation changes: single edits, Undo and bulk triage.
 *
 * - The change shows at once and is confirmed or taken back by the answer.
 * - The writes of a row reach the database in the order they were made. A
 *   write that is not answered in time stops holding up the next one.
 * - Whenever an answer does not say what is stored (failure, no answer, bulk)
 *   the rows are read again. So once every write is settled, each row shows
 *   what the database holds, whichever view is open by then.
 */
import type { WindowAPI } from '../../../shared/types/api'
import { isIpcError } from '../../../shared/types/errors'
import {
  annotationsChanged,
  databaseSession,
  outdateReads,
  rowKey,
  showUnanswered,
  storeWritten,
  type AnnotationRow,
  type AnnotationRowRef
} from './annotation-cache'
import { answeredWithin, rereadAnnotations } from './annotation-loads'

/** How long a write may hold up the next one of its row (a bulk write takes longer). */
export const WRITE_TIMEOUT_MS = 5000
const WRITE_TIMEOUT_PER_ROW_MS = 20
/** When to look whether an unanswered write reached the database after all. */
const REREAD_DELAYS_MS = [0, 5000, 15_000, 60_000]

export class WriteNotAnsweredError extends Error {
  constructor() {
    super(
      'The database did not answer in time. The change may not be saved; the table shows what is stored.'
    )
  }
}

/** The last write of each row of the open database: resolves once the next one may be sent. */
const lastTurns = new Map<string, Promise<void>>()

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Reads the rows until that worked and `request`, if any, can no longer change them. */
async function showStored(
  api: WindowAPI,
  rows: AnnotationRowRef[],
  request?: Promise<unknown>
): Promise<void> {
  const session = databaseSession()
  let isAnswered = request === undefined
  // A lost connection is no answer: the request may still be carried out.
  const answered = new Promise<void>((resolve) => {
    const done = (): void => {
      isAnswered = true
      resolve()
    }
    request?.then(done, (error) => isIpcError(error) && done())
  })
  for (const ms of REREAD_DELAYS_MS) {
    if (ms > 0) await (isAnswered ? delay(ms) : Promise.race([answered, delay(ms)]))
    if (databaseSession() !== session) return
    const wasAnswered = isAnswered
    if ((await rereadAnnotations(api, rows)) && wasAnswered) return
  }
  if (isAnswered) return
  await answered
  if (databaseSession() === session) await rereadAnnotations(api, rows)
}

export interface AnnotationWrite<T> {
  /** One row, or several of one case. */
  rows: AnnotationRowRef[]
  /** The change as stored, shown while the database has not answered. */
  change: AnnotationRow
  send: () => Promise<T>
  /** The stored row, when the answer contains it. */
  storedRow?: (answer: T) => AnnotationRow | null | undefined
}

/** Sends a write in its turn; rejects when it failed or was not answered. */
export async function writeAnnotations<T>(
  api: WindowAPI,
  { rows, change, send, storedRow }: AnnotationWrite<T>
): Promise<T> {
  const session = databaseSession()
  const keys = rows.map((row) => `${session}:${rowKey(row)}`)
  const earlier = keys.flatMap((key) => lastTurns.get(key) ?? [])
  let endTurn!: () => void
  const turn = new Promise<void>((resolve) => (endTurn = resolve))
  for (const key of keys) lastTurns.set(key, turn)
  const takeBack = showUnanswered(rows, change)

  let request: Promise<T> | undefined
  try {
    if (earlier.length > 0) {
      await Promise.all(earlier)
      if (databaseSession() !== session) throw new Error('another database was opened')
    }
    request = send()
    const answer = await answeredWithin(
      request,
      WRITE_TIMEOUT_MS + WRITE_TIMEOUT_PER_ROW_MS * (rows.length - 1),
      () => new WriteNotAnsweredError()
    )
    if (databaseSession() === session) {
      const stored = storedRow?.(answer) ?? undefined
      outdateReads(rows)
      for (const row of rows) storeWritten(row, { ...change, ...stored }, stored !== undefined)
      if (stored === undefined) void showStored(api, rows)
    }
    return answer
  } catch (error) {
    if (request !== undefined && databaseSession() === session) {
      outdateReads(rows)
      void showStored(api, rows, request)
    }
    throw error
  } finally {
    takeBack()
    annotationsChanged()
    for (const key of keys) if (lastTurns.get(key) === turn) lastTurns.delete(key)
    endTurn()
  }
}
