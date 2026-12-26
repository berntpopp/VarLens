/**
 * SQLite schema v63 (#744, mirrors PG 0044): deletions and other variants with
 * several reference bases get the `end_pos` an import stores now, so that a panel
 * region finds one that starts before it. Rules: shared/genome/sequence-end.ts.
 *
 * The region filters find spans by position now and need an index only for long
 * ones. idx_cvs_long_span replaces idx_cvs_end_pos; idx_variants_end_pos had no
 * reader and would take an entry for every deletion.
 */
import type Database from 'better-sqlite3-multiple-ciphers'

import {
  HAS_SEQUENCE_END_SQL,
  longSpanSql,
  SEQUENCE_END_SQL
} from '../../shared/genome/sequence-end'
import { MARK_STALE_SQL, TOUCH_VARIANT_EDIT_SQL } from '../../shared/sql/cohort-summary-rebuild'
import { withoutSearchTrigger } from './severity-rank-migration'

const fillSql = (table: string): string =>
  `UPDATE ${table} SET end_pos = ${SEQUENCE_END_SQL}
    WHERE end_pos IS NULL AND ${HAS_SEQUENCE_END_SQL}`

/** False for the bare legacy shapes (tests, early fragments) that lack the table or a column. */
function canFill(db: Database.Database, table: string): boolean {
  const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all()
  return ['pos', 'ref', 'alt', 'end_pos'].every((column) => columns.includes(column))
}

/** One transaction; a second run finds nothing to fill. */
export function migrateSequenceEnds(db: Database.Database): void {
  db.transaction(() => {
    db.exec('DROP INDEX IF EXISTS idx_variants_end_pos')
    let filled = 0
    if (canFill(db, 'variants')) {
      // `end_pos` is not part of the search index.
      withoutSearchTrigger(db, () => {
        filled = db.prepare(fillSql('variants')).run().changes
      })
    }
    if (!canFill(db, 'cohort_variant_summary')) return
    db.exec(`DROP INDEX IF EXISTS idx_cvs_end_pos;
      CREATE INDEX IF NOT EXISTS idx_cvs_long_span
        ON cohort_variant_summary(chr, end_pos) WHERE ${longSpanSql()}`)
    if (filled === 0) return
    // A summary row holds the highest end of its carriers, which share one REF: the
    // same rule fills it. Only an END of a file that is too low needs a recount.
    db.exec(fillSql('cohort_variant_summary'))
    db.exec(TOUCH_VARIANT_EDIT_SQL)
    const tooLow = db.prepare(
      `SELECT 1 FROM cohort_variant_summary
        WHERE end_pos < ${SEQUENCE_END_SQL} AND ${HAS_SEQUENCE_END_SQL} LIMIT 1`
    )
    if (tooLow.get() !== undefined) db.exec(MARK_STALE_SQL)
  })()
}
