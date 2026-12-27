/**
 * What an import session does to the database before its first file, in the
 * caller's write transaction: recovery of interrupted imports, the teardown
 * the bulk insert needs and the start of the cohort-summary upkeep.
 *
 * Runs inside worker threads: no MainLogger / Electron imports.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'

import {
  isImportSessionOpen,
  openImportSummarySession,
  type ImportSummarySession
} from '../database/cohort-summary-case-add'
import { ftsTriggersComplete, tearDownFtsTriggers } from '../database/fts-trigger-management'
import { DROP_INDEXES, keepsIndexesForSession } from './import-index-sql'
import { discardInterruptedImports, hasInterruptedImports } from './import-recovery'
import { rebuildCohortSummary } from './worker-db'

export interface ImportSessionStart {
  summary: ImportSummarySession
  keepIndexes: boolean
  keepsFtsTriggers: boolean
  /** Highest variant id already in the search index; null: rebuild the whole index at the end. */
  ftsWatermark: number | null
}

export function startImportSession(
  db: DatabaseType,
  options: {
    fileCount: number
    discardCaseIds: readonly number[]
    deleteCase: (caseId: number) => void
    onSummaryStale: () => void
  }
): ImportSessionStart {
  const { fileCount, discardCaseIds, deleteCase, onSummaryStale } = options
  // Recovery, before anything is counted or dropped: what interrupted
  // imports left behind goes (import-recovery.ts) — the case a dead worker
  // was filling, named by the main process, and every case that was never
  // published. The FTS triggers, still up, take its rows out of the index.
  const ftsTriggersLive = ftsTriggersComplete(db)
  const priorRecoveryNeeded = hasInterruptedImports(db) || isImportSessionOpen(db)
  discardInterruptedImports(db, discardCaseIds, deleteCase)

  // FTS row triggers are retained on clean incremental sessions (#612).
  // A bulk load relative to what is stored (import-index-sql.ts) drops
  // the non-essential indexes and rebuilds both at the end. A small session
  // with prior recovery or discarded cases keeps indexes but drops triggers
  // and indexes above the watermark (#559). Clean small imports keep triggers
  // live so rows are indexed incrementally.
  const storedCases = (db.prepare('SELECT COUNT(*) AS c FROM cases').get() as { c: number }).c
  const keepIndexes = keepsIndexesForSession(storedCases, fileCount)
  const keepsFtsTriggers =
    keepIndexes && !priorRecoveryNeeded && discardCaseIds.length === 0 && ftsTriggersLive

  let ftsWatermark: number | null = null
  if (!keepsFtsTriggers) {
    ftsWatermark = keepIndexes && ftsTriggersLive ? maxVariantId(db) : null
    tearDownFtsTriggers(db)
  }
  if (!keepIndexes) db.exec(DROP_INDEXES)

  // The cohort summary stays exact after every file instead of going stale
  // for the session (cohort-summary-case-add.ts). A crashed worker may have
  // published its file before dying, so a recovery session rebuilds once
  // first.
  const summary = openImportSummarySession(db, {
    forceRebuild: discardCaseIds.length > 0,
    rebuild: () => rebuildCohortSummary(db),
    onWarning: (warning) => console.warn(`[import-worker] ${warning}`),
    onStale: onSummaryStale
  })
  return { summary, keepIndexes, keepsFtsTriggers, ftsWatermark }
}

function maxVariantId(db: DatabaseType): number {
  return (db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM variants').get() as { id: number }).id
}
