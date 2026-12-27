/**
 * The one way a stored annotation changes: single edits, Undo and bulk triage.
 *
 * - The change shows at once and is confirmed or taken back by the answer.
 * - The writes of a row reach the database in the order they were made. A
 *   write that is not answered in time stops holding up the next one.
 * - Whenever an answer does not say what is stored (failure, no answer, bulk)
 *   the rows are read again. So once every write is settled, each row shows
 *   what the database holds, whichever view is open by then.
 * - The server may still carry out a write it did not answer in time, even
 *   after the next one. Reading again finds that out, and the writer is told.
 */
import {
  ANNOTATION_NOT_ANSWERED,
  annotationWriteTimeoutMs
} from '../../../shared/config/annotation-writes.config'
import type { WindowAPI } from '../../../shared/types/api'
import { storedValueConflict } from '../../../shared/types/expected-values'
import { isIpcError } from '../../../shared/types/errors'
import {
  annotationsChanged,
  confirmedAnnotation,
  databaseSession,
  hasUnansweredWrite,
  isCurrentRead,
  nextClockTime,
  outdateReads,
  rowKey,
  showUnanswered,
  storeWritten,
  type AnnotationRow,
  type AnnotationRowRef
} from './annotation-cache'
import { answeredWithin, rereadAnnotations } from './annotation-loads'
import { trackSave } from '../stores/saves-under-way'
import { isNotAnswered } from '../utils/ipc-result'

/** When to look whether an unanswered write reached the database after all. */
const REREAD_DELAYS_MS = [0, 5000, 15_000, 60_000]

export class WriteNotAnsweredError extends Error {
  constructor() {
    super(ANNOTATION_NOT_ANSWERED)
  }
}

/** The write was still waiting when the database was closed. */
export class OtherDatabaseError extends Error {
  constructor() {
    super('Not changed: another database is open now.')
  }
}

/** What became of a write that was not answered: stored after all, or stored over a later one. */
export interface LateOutcome {
  kind: 'saved' | 'overruled'
  /** The changed fields as they are stored now. */
  stored: AnnotationRow
}

interface UnansweredWrite {
  rows: AnnotationRowRef[]
  change: AnnotationRow
  /** What was saved after it, by row. */
  later: Map<string, AnnotationRow>
}
const unansweredWrites = new Set<UnansweredWrite>()

/** Whether an earlier change of the row was stored is not known yet. */
export function isFollowedUp(row: AnnotationRowRef): boolean {
  const key = rowKey(row)
  return [...unansweredWrites].some(({ rows }) => rows.some((other) => rowKey(other) === key))
}

function noteLaterWrite(rows: AnnotationRowRef[], change: AnnotationRow): void {
  for (const { later } of unansweredWrites) {
    for (const key of rows.map(rowKey)) later.set(key, { ...later.get(key), ...change })
  }
}

/** Judges by what was read last; null while there is nothing (new) to tell. */
function lateOutcome({ rows, change, later }: UnansweredWrite): LateOutcome | null {
  const fields = Object.keys(change) as Array<keyof AnnotationRow>
  let isSaved = true
  for (const row of rows) {
    const read = confirmedAnnotation(row)
    const since = later.get(rowKey(row)) ?? {}
    const stored = Object.fromEntries(fields.map((f) => [f, read?.[f] ?? null])) as AnnotationRow
    for (const f of fields) {
      const isStored = stored[f] === (change[f] ?? null)
      if (isStored && f in since && (since[f] ?? null) !== stored[f]) {
        return { kind: 'overruled', stored }
      }
      if (!isStored || f in since) isSaved = false
    }
  }
  // A newer change is already on its way: its own outcome is what counts.
  return isSaved && !rows.some(hasUnansweredWrite) ? { kind: 'saved', stored: change } : null
}

/** The last write of each row of the open database: resolves once the next one may be sent. */
const lastTurns = new Map<string, Promise<void>>()

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Reads the rows until that worked and `request`, if any, can no longer change them. */
async function showStored(
  api: WindowAPI,
  rows: AnnotationRowRef[],
  request?: Promise<unknown>,
  onRead: () => void = () => {}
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
    const isRead = await rereadAnnotations(api, rows)
    if (isRead) onRead()
    if (isRead && wasAnswered) return
  }
  if (isAnswered) return
  await Promise.allSettled([request])
  if (databaseSession() === session && (await rereadAnnotations(api, rows))) onRead()
}

/** Follows a write that was not answered until it is known what became of it. */
async function followUp(
  api: WindowAPI,
  { rows, change, onLate }: Pick<AnnotationWrite<unknown>, 'rows' | 'change' | 'onLate'>,
  request: Promise<unknown>
): Promise<void> {
  const write: UnansweredWrite = { rows, change, later: new Map() }
  unansweredWrites.add(write)
  try {
    await showStored(api, rows, request, () => {
      const outcome = unansweredWrites.has(write) ? lateOutcome(write) : null
      if (outcome === null) return
      unansweredWrites.delete(write)
      onLate?.(outcome)
    })
  } finally {
    unansweredWrites.delete(write)
  }
}

export interface AnnotationWrite<T> {
  /** One row, or several of one case. */
  rows: AnnotationRowRef[]
  /** The change as stored, shown while the database has not answered. */
  change: AnnotationRow
  send: () => Promise<T>
  /** The stored row, when the answer contains it. */
  storedRow?: (answer: T) => AnnotationRow | null | undefined
  /** Runs in the write's turn, before it is sent; calls it off by throwing. */
  beforeSend?: () => Promise<void>
  /** A write that was rejected as not answered turned out to be stored. */
  onLate?: (outcome: LateOutcome) => void
}

/** Sends a write in its turn; rejects when it failed or was not answered. */
export const writeAnnotations = <T>(api: WindowAPI, write: AnnotationWrite<T>): Promise<T> =>
  trackSave(writeInTurn(api, write))

async function writeInTurn<T>(api: WindowAPI, write: AnnotationWrite<T>): Promise<T> {
  const { rows, change, send, storedRow, beforeSend } = write
  const session = databaseSession()
  const keys = rows.map((row) => `${session}:${rowKey(row)}`)
  const earlier = keys.flatMap((key) => lastTurns.get(key) ?? [])
  let endTurn!: () => void
  const turn = new Promise<void>((resolve) => (endTurn = resolve))
  for (const key of keys) lastTurns.set(key, turn)
  const takeBack = showUnanswered(rows, change)

  let request: Promise<T> | undefined
  try {
    if (earlier.length > 0) await Promise.all(earlier)
    if (databaseSession() === session) await beforeSend?.()
    if (databaseSession() !== session) throw new OtherDatabaseError()
    const sentAt = nextClockTime()
    request = send()
    const answer = await answeredWithin(
      request,
      annotationWriteTimeoutMs(rows.length),
      () => new WriteNotAnsweredError()
    )
    if (databaseSession() === session) {
      const stored = storedRow?.(answer) ?? undefined
      // Another session may have changed the row after this write and before its answer.
      const isCurrent = rows.every((row) => isCurrentRead(row, sentAt))
      outdateReads(rows)
      for (const row of rows) {
        storeWritten(row, { ...change, ...stored }, stored !== undefined, change)
      }
      noteLaterWrite(rows, change)
      if (stored === undefined || !isCurrent) void showStored(api, rows)
    }
    return answer
  } catch (error) {
    if (request !== undefined && databaseSession() === session) {
      outdateReads(rows)
      // A refused write says what is stored instead.
      const refused = rows.length === 1 ? storedValueConflict(error)?.stored : undefined
      if (refused) storeWritten(rows[0], refused as AnnotationRow, false)
      void (isIpcError(error) ? showStored(api, rows) : followUp(api, write, request))
    }
    // The web client gives up at the same time as we do.
    throw isNotAnswered(error) ? new WriteNotAnsweredError() : error
  } finally {
    takeBack()
    annotationsChanged()
    for (const key of keys) if (lastTurns.get(key) === turn) lastTurns.delete(key)
    endTurn()
  }
}
