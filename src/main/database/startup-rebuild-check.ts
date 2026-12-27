import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { sessionIndexesMissing } from '../workers/import-index-sql'
import { isImportSessionOpen } from './cohort-summary-case-add'
import { isCohortSummaryStale } from './cohort-summary-case-removal'

/**
 * Whether the cohort summary tables need a rebuild when a database is opened: variants
 * exist and the summary is empty or flagged stale (never built, cleared, or outdated), or
 * an import session died before its orderly end (`import_session_open` marker).
 * Uses lightweight EXISTS queries instead of COUNT(*).
 */
export function needsStartupRebuild(db: DatabaseType): boolean {
  const summaryRow = db.prepare('SELECT 1 FROM cohort_variant_summary LIMIT 1').get()
  const variantRow = db.prepare('SELECT 1 FROM variants LIMIT 1').get()
  // An import session that never reached its orderly end leaves the
  // summary in an unknown state (cohort-summary-case-add.ts); one killed
  // before it set its marker leaves only its dropped indexes missing.
  if (isImportSessionOpen(db) || sessionIndexesMissing(db)) return true
  if (variantRow === undefined) return false
  // Empty, or flagged stale (a migration, or a writer that could not patch it).
  return summaryRow === undefined || isCohortSummaryStale(db)
}
