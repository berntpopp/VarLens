/**
 * Tells whether the rows of the cohort summary still have the rowids that the compound-het
 * index knows (compound-het-index.ts). A VACUUM by another program and a re-key number
 * them anew, in the same order: any gap before the last row moves it.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'

const ANCHOR_KEY = 'compound_het_anchor'
const ANCHOR_VALUE_SQL =
  "s.rowid || ' ' || s.chr || ' ' || s.pos || ' ' || s.ref || ' ' || s.alt || ' ' || s.variant_type || ' ' || COALESCE(s.genome_build, '')"

export const anchorHolds = (db: DatabaseType): boolean =>
  db
    .prepare(
      `SELECT 1 FROM cohort_summary_meta m
       JOIN cohort_variant_summary s ON s.rowid = CAST(m.value AS INTEGER)
       WHERE m.key = '${ANCHOR_KEY}' AND m.value = ${ANCHOR_VALUE_SQL}`
    )
    .get() !== undefined

/** The last row is the anchor from now on. */
export function setAnchor(db: DatabaseType): void {
  db.exec(`INSERT OR REPLACE INTO cohort_summary_meta (key, value)
    SELECT '${ANCHOR_KEY}', ${ANCHOR_VALUE_SQL} FROM cohort_variant_summary s
    ORDER BY s.rowid DESC LIMIT 1`)
}
