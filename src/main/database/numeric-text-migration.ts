/**
 * SQLite schema v61: missing numbers stored as text become NULL.
 *
 * The columnar JSON import passed the cells of its number columns on as they
 * were, so an empty or `.` cell was stored as TEXT. SQLite sorts any text above
 * every number: "gnomAD AF <= x" hid such a variant (a missing value is meant
 * to pass), and the cohort summary took the text as the highest CADD. Imports
 * store NULL now.
 *
 * Only text that is no number can be there: the REAL affinity of these columns
 * converts '0.01' on its way in. Other importers and columns always parsed
 * their numbers. PostgreSQL has typed columns and cannot hold such a value.
 */
import type Database from 'better-sqlite3-multiple-ciphers'

import { MARK_STALE_SQL, TOUCH_VARIANT_EDIT_SQL } from '../../shared/sql/cohort-summary-rebuild'
import { hasTable } from './contig-rename-sqlite'
import { withoutSearchTrigger } from './severity-rank-migration'

type Db = Database.Database

/** The number columns the columnar JSON import filled with unparsed cells. */
const AFFECTED_COLUMNS = {
  variants: ['gnomad_af', 'cadd', 'qual', 'hpo_sim_score'],
  variant_transcripts: ['hpo_sim_score']
} as const

/** Set the text in number columns of `table` to NULL; false (and no write) when there is none. */
function clearText(db: Db, table: keyof typeof AFFECTED_COLUMNS): boolean {
  const stored = new Set(db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all())
  // Bare legacy shapes (tests, early fragments) may lack the table or a column.
  const columns = AFFECTED_COLUMNS[table].filter((column) => stored.has(column))
  if (columns.length === 0) return false
  const isText = columns.map((column) => `typeof(${column}) = 'text'`).join(' OR ')
  if (db.prepare(`SELECT 1 FROM ${table} WHERE ${isText} LIMIT 1`).get() === undefined) return false
  const values = columns.map(
    (c) => `${c} = CASE WHEN typeof(${c}) = 'text' THEN NULL ELSE ${c} END`
  )
  const update = (): void =>
    void db.exec(`UPDATE ${table} SET ${values.join(', ')} WHERE ${isText}`)
  // None of these columns is part of the search index.
  if (table === 'variants') withoutSearchTrigger(db, update)
  else update()
  return true
}

/** One transaction; a second run finds nothing to clear. */
export function migrateNumericText(db: Db): void {
  db.transaction(() => {
    clearText(db, 'variant_transcripts') // Neither the summary nor the column metadata reads it.
    if (clearText(db, 'variants') && hasTable(db, 'cohort_summary_meta')) {
      db.exec(TOUCH_VARIANT_EDIT_SQL)
      db.exec(MARK_STALE_SQL)
    }
  })()
}
