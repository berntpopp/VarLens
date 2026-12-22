import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { isImportSessionOpen } from '../database/cohort-summary-case-add'
import {
  openCaseSummaryRemoval,
  type CaseSummaryRemoval
} from '../database/cohort-summary-case-removal'
import { runWithWriteLock } from './write-lock'

/**
 * Delete operations extracted from delete-worker for testability.
 * Accept an opened DB connection — caller manages lifecycle.
 */

export interface IncrementalDeleteOptions {
  /** Polled between cases and while waiting for the write lock; true stops before the next case. */
  isCancelled: () => boolean
  /** Called after each case with (deletedSoFar, total). */
  onProgress: (current: number, total: number) => void
  /**
   * Incremental cohort-summary upkeep, applied inside each case's delete
   * transaction. Null/absent leaves the summary to the caller (full rebuild).
   */
  summary?: CaseSummaryRemoval | null
}

export interface IncrementalDeleteResult {
  deleted: number
  cancelled: boolean
}

/**
 * Incremental summary upkeep for a delete job, or null when the job must end
 * with one full rebuild instead: delete-all, a stale or missing summary, or an
 * import session that is open (or died open). The removal recomputes
 * coordinates from the remaining variants, which include the half-inserted
 * case of a running import; that case would then be counted a second time
 * when the session merges it (cohort-summary-case-add.ts).
 */
export function openSummaryRemovalForDelete(
  db: DatabaseType,
  deletingAll: boolean
): CaseSummaryRemoval | null {
  if (deletingAll) return null
  const removal = openCaseSummaryRemoval(db)
  return removal !== null && isImportSessionOpen(db) ? null : removal
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Ids of every case, used to drive a cancellable delete-all. */
export function listAllCaseIds(db: DatabaseType): number[] {
  return (db.prepare('SELECT id FROM cases ORDER BY id').all() as { id: number }[]).map(
    (row) => row.id
  )
}

/**
 * Delete cases one transaction per case. Yields to the worker
 * event loop between cases so a `cancel` message can be observed, which makes
 * the job cancellable at case granularity (every committed case is complete:
 * its variants, annotations, FTS rows (row triggers) and — with `options.summary` — cohort-summary contribution are gone together).
 */
export async function deleteCasesIncrementally(
  db: DatabaseType,
  caseIds: readonly number[],
  options: IncrementalDeleteOptions
): Promise<IncrementalDeleteResult> {
  const deleteCase = db.prepare('DELETE FROM cases WHERE id = ?')
  const summary = options.summary ?? null
  const isUnpublished = db.prepare("SELECT 1 FROM cases WHERE id = ? AND import_status != 'ready'")
  const deleteOne = (caseId: number): number => {
    // A case that was never published is in no summary row
    // (import-worker.ts publishCase): only its rows go.
    if (isUnpublished.get(caseId) !== undefined) return deleteCase.run(caseId).changes
    summary?.beforeDelete(caseId)
    const changes = deleteCase.run(caseId).changes
    if (changes > 0) summary?.afterDelete()
    return changes
  }

  let deleted = 0
  let cancelled = false
  options.onProgress(0, caseIds.length)

  for (const [index, caseId] of caseIds.entries()) {
    const outcome = await runWithWriteLock(db, () => deleteOne(caseId), {
      isCancelled: options.isCancelled
    })
    if (!outcome.done) {
      cancelled = true
      break
    }
    deleted += outcome.value
    options.onProgress(index + 1, caseIds.length)
    await yieldToEventLoop()
  }

  return { deleted, cancelled }
}
