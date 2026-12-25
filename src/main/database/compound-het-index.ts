/**
 * The compound-het index of the cohort on SQLite (shared/sql/compound-het-index-sql.ts):
 * whether a search can use it, and filling it. The rebuild worker fills it in the
 * background (`fillCompoundHetIndex`); the triggers of schema v65 note what is outdated.
 *
 * It knows a summary row by its rowid. SQLite keeps those, except in a VACUUM by another
 * program or a re-key: those number the rows anew, in the same order. The last row tells:
 * any gap before it moves it (`ANCHOR_HOLDS_SQL`).
 *
 * Runs in worker threads as well: no MainLogger / Electron imports.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { RESET_COMPOUND_HET_INDEX_SQL } from '../../shared/sql/cohort-summary-rebuild'
import {
  clearSlotsSql,
  compoundHetFillSql,
  compoundHetGapSql,
  COMPOUND_HET_MODES,
  compoundHetModes,
  firstSlots,
  freeSlotNumbers,
  missingSlotsSql,
  outdatedSlotsSql,
  twinSummaryIdsSql,
  type CompoundHetTables
} from '../../shared/sql/compound-het-index-sql'
import { windowGenesSql, type CompoundHetWindow } from '../../shared/sql/compound-het-window-sql'
import { isImportSessionOpen } from './cohort-summary-case-add'
import { isCohortSummaryStale } from './cohort-summary-case-removal'

const TABLES: CompoundHetTables = { dialect: 'sqlite', table: (name) => name }

/** Variant rows read under one write lock, and at least one case: a second or two. */
const ROWS_PER_BATCH = 500_000

const ANCHOR_KEY = 'compound_het_anchor'
const ANCHOR_VALUE_SQL =
  "s.rowid || ' ' || s.chr || ' ' || s.pos || ' ' || s.ref || ' ' || s.alt || ' ' || s.variant_type || ' ' || COALESCE(s.genome_build, '')"
const ANCHOR_HOLDS_SQL = `SELECT EXISTS (
    SELECT 1 FROM cohort_summary_meta m
    JOIN cohort_variant_summary s ON s.rowid = CAST(m.value AS INTEGER)
    WHERE m.key = '${ANCHOR_KEY}' AND m.value = ${ANCHOR_VALUE_SQL}
  )`

/** Bit aggregates that SQLite lacks; every connection that reads or fills the index needs them. */
export function registerBitAggregates(db: DatabaseType): void {
  db.aggregate<number>('bits_or', {
    deterministic: true,
    start: 0,
    step: (seen, bits) => (seen | bits) >>> 0
  })
  db.aggregate<{ once: number; twice: number }>('bits_twice', {
    deterministic: true,
    start: () => ({ once: 0, twice: 0 }),
    step: (seen, value) => {
      const bits = value as unknown as number
      seen.twice |= seen.once & bits
      seen.once |= bits
    },
    result: (seen) => seen.twice >>> 0
  })
}

const anchorHolds = (db: DatabaseType): boolean => db.prepare(ANCHOR_HOLDS_SQL).pluck().get() === 1

/** How to read the index for these modes now; null when a case or a family they need is missing. */
export function readableCompoundHetIndex(
  db: DatabaseType,
  inheritanceModes: readonly string[] | undefined
): { twins: boolean } | null {
  const modes = compoundHetModes(inheritanceModes)
  if (modes.length === 0) return null
  const state = db.prepare(compoundHetGapSql(TABLES, modes)).get() as { gap: number; twins: number }
  return state.gap === 1 || !anchorHolds(db) ? null : { twins: state.twins === 1 }
}

/** The window made of `rows`, read with `step: 'window'` (compound-het-window-sql.ts). */
export function readCompoundHetWindow(db: DatabaseType, rows: object[]): CompoundHetWindow {
  const ids = (rows as Array<{ summary_id: number }>).map((row) => row.summary_id)
  const genes = db.prepare(windowGenesSql(TABLES, '?')).pluck().all(JSON.stringify(ids))
  return { ids, genes: genes as string[] }
}

/** The summary can be indexed, and something is missing. */
export function compoundHetIndexNeedsFill(db: DatabaseType): boolean {
  const summary = db.prepare('SELECT 1 FROM cohort_variant_summary LIMIT 1').get()
  if (summary === undefined || isCohortSummaryStale(db) || isImportSessionOpen(db)) return false
  return readableCompoundHetIndex(db, COMPOUND_HET_MODES) === null
}

interface Slot {
  case_id: number
  group_id: number
}

function nextMissing(db: DatabaseType, maxRows: number): Slot[] {
  const missing = COMPOUND_HET_MODES.map((mode) => missingSlotsSql(TABLES, mode))
  const slots = db
    .prepare(
      `SELECT m.case_id, m.group_id, c.variant_count FROM (${missing.join(' UNION ALL ')}) m
         JOIN cases c ON c.id = m.case_id ORDER BY m.case_id, m.group_id`
    )
    .all() as Array<Slot & { variant_count: number }>
  return firstSlots(slots, maxRows)
}

/** Forgets what is outdated: the slots of changed cases and families, or all of them. */
function dropOutdated(db: DatabaseType): void {
  if (!anchorHolds(db)) {
    db.exec(RESET_COMPOUND_HET_INDEX_SQL)
  } else if (db.prepare('SELECT 1 FROM compound_het_changes LIMIT 1').get() !== undefined) {
    const outdated = outdatedSlotsSql(TABLES, 'compound_het_changes')
    db.exec(`${clearSlotsSql(TABLES, outdated)};
      DELETE FROM compound_het_carriers WHERE het | paternal | maternal = 0;
      DELETE FROM compound_het_slots WHERE slot IN (${outdated});`)
  }
  db.exec('DELETE FROM compound_het_changes')
}

/**
 * Index the next cases and families that are missing. Call in a write transaction, until
 * it returns false: nothing is missing, or the summary waits for its rebuild.
 */
export function fillCompoundHetIndex(db: DatabaseType, maxRows = ROWS_PER_BATCH): boolean {
  if (!compoundHetIndexNeedsFill(db)) return false
  dropOutdated(db)
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS compound_het_targets
      (slot INTEGER PRIMARY KEY, case_id INTEGER, group_id INTEGER);
    DELETE FROM temp.compound_het_targets;`)
  const addTarget = db.prepare('INSERT INTO temp.compound_het_targets VALUES (?, ?, ?)')
  const batch = nextMissing(db, maxRows)
  const taken = db.prepare('SELECT slot FROM compound_het_slots').pluck().all() as number[]
  const numbers = freeSlotNumbers(taken, batch.length)
  batch.forEach((slot, i) => addTarget.run(numbers[i], slot.case_id, slot.group_id))
  db.exec(`
    INSERT INTO compound_het_carriers (summary_id, gene_symbol, word, het, paternal, maternal)
    ${compoundHetFillSql(TABLES, 'temp.compound_het_targets', 'CROSS JOIN')}
    ON CONFLICT (gene_symbol, word, summary_id) DO UPDATE SET
      het = het | excluded.het, paternal = paternal | excluded.paternal,
      maternal = maternal | excluded.maternal;
    INSERT INTO compound_het_slots (slot, case_id, group_id)
      SELECT slot, case_id, group_id FROM temp.compound_het_targets;
    INSERT OR REPLACE INTO cohort_summary_meta (key, value)
      SELECT '${ANCHOR_KEY}', ${ANCHOR_VALUE_SQL} FROM cohort_variant_summary s
      ORDER BY s.rowid DESC LIMIT 1;`)
  const twins = db.prepare(twinSummaryIdsSql(TABLES)).pluck().all()
  if (twins.length > 0) {
    db.prepare(
      `UPDATE compound_het_carriers SET twin = 1
        WHERE twin = 0 AND +summary_id IN (SELECT value FROM json_each(?))`
    ).run(JSON.stringify(twins))
  }
  return compoundHetIndexNeedsFill(db)
}
