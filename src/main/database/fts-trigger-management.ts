import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { EXTENSION_FTS_TABLES } from './variant-extension-registry'

const BASE_FTS_TABLE = 'variants_fts'

/** Consequence terms and transcripts of the variant rows (v64); search reads both tables. */
export const VARIANT_TERMS_FTS_TABLE = 'variant_terms_fts'

/**
 * SQLite schema v64: create {@link VARIANT_TERMS_FTS_TABLE}, index every stored
 * row and add the triggers. One transaction: a stop on the way leaves nothing
 * behind, and the next start begins again. Bare legacy shapes (tests, early
 * fragments) without the columns are skipped.
 */
export function migrateVariantTermsFts(db: DatabaseType): void {
  const columns = db.prepare("SELECT name FROM pragma_table_info('variants')").pluck().all()
  if (!columns.includes('func') || !columns.includes('transcript')) return
  // No prefix index and no column sizes: they would grow it by 60 % and 40 %, and no search was faster.
  db.transaction(() => {
    db.exec(`
    DROP TABLE IF EXISTS ${VARIANT_TERMS_FTS_TABLE};
    CREATE VIRTUAL TABLE ${VARIANT_TERMS_FTS_TABLE} USING fts5(
      func,
      transcript,
      content='variants',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 1',
      columnsize=0
    );
    INSERT INTO ${VARIANT_TERMS_FTS_TABLE}(${VARIANT_TERMS_FTS_TABLE}) VALUES('rebuild');
  `)
    ensureSecondaryFtsTriggers(db)
  })()
}

/** Every FTS table but `variants_fts`: what it indexes, and the column that is its rowid. */
const SECONDARY_FTS_TABLES = [
  { ftsTable: VARIANT_TERMS_FTS_TABLE, sourceTable: 'variants', key: 'id' },
  ...EXTENSION_FTS_TABLES.map(({ ftsTable, sourceTable }) => ({
    ftsTable,
    sourceTable,
    key: 'variant_id'
  }))
]

/** Map of trigger name → CREATE TRIGGER SQL for restoration. */
export type TriggerSnapshot = Record<string, string>

/**
 * Query sqlite_master for FTS tables that exist right now. Safe to call
 * before migrations v26 and v64 apply — returns only variants_fts in that case.
 */
export function detectPresentFtsTables(db: DatabaseType): string[] {
  const expected = [BASE_FTS_TABLE, ...SECONDARY_FTS_TABLES.map((e) => e.ftsTable)]
  const placeholders = expected.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
    .all(...expected) as { name: string }[]
  return rows.map((r) => r.name)
}

/**
 * Drop ai/au/ad triggers for every present FTS table. Returns a snapshot
 * keyed by trigger name so restoreFtsTriggers can rebuild them.
 */
export function tearDownFtsTriggers(db: DatabaseType): TriggerSnapshot {
  const present = detectPresentFtsTables(db)
  const snapshot: TriggerSnapshot = {}
  for (const ftsTable of present) {
    for (const suffix of ['_ai', '_au', '_ad']) {
      const triggerName = `${ftsTable}${suffix}`
      const row = db
        .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
        .get(triggerName) as { sql: string } | undefined
      if (row !== undefined && row.sql !== null) {
        snapshot[triggerName] = row.sql
      }
      db.exec(`DROP TRIGGER IF EXISTS ${triggerName}`)
    }
  }
  return snapshot
}

/** How many of the present FTS tables' insert/update/delete triggers exist. */
function countFtsTriggers(db: DatabaseType): { found: number; expected: number } {
  const names = detectPresentFtsTables(db).flatMap((t) => [`${t}_ai`, `${t}_au`, `${t}_ad`])
  const found = db
    .prepare(
      `SELECT COUNT(*) AS c FROM sqlite_master
        WHERE type = 'trigger' AND name IN (${names.map(() => '?').join(', ')})`
    )
    .get(...names) as { c: number }
  return { found: found.c, expected: names.length }
}

/** True when every present FTS table has its insert/update/delete triggers. */
export function ftsTriggersComplete(db: DatabaseType): boolean {
  const { found, expected } = countFtsTriggers(db)
  return found === expected
}

/**
 * True when any FTS trigger exists. A session that tore them down finds one
 * again when a delete or rebuild job restored them meanwhile: rows were then
 * indexed (or unindexed) by trigger, and only a full rebuild is exact.
 */
export function anyFtsTrigger(db: DatabaseType): boolean {
  return countFtsTriggers(db).found > 0
}

/** Recreate triggers from a snapshot produced by tearDownFtsTriggers. */
export function restoreFtsTriggers(db: DatabaseType, snapshot: TriggerSnapshot): void {
  for (const sql of Object.values(snapshot)) {
    db.exec(sql)
  }
}

/**
 * Create the row triggers of every present FTS table but `variants_fts` (v26, v64) that
 * lacks them. A torn-down bracket that never restored its snapshot lost them
 * for good (#551); the columns come from the FTS table itself.
 */
export function ensureSecondaryFtsTriggers(db: DatabaseType): void {
  const present = new Set(detectPresentFtsTables(db))
  for (const { ftsTable: t, sourceTable: src, key } of SECONDARY_FTS_TABLES) {
    if (!present.has(t)) continue
    const cols = ftsColumns(db, t)
    const list = cols.join(', ')
    const values = (row: 'new' | 'old'): string => cols.map((c) => `${row}.${c}`).join(', ')
    const remove = `INSERT INTO ${t}(${t}, rowid, ${list}) VALUES ('delete', old.${key}, ${values('old')});`
    const add = `INSERT INTO ${t}(rowid, ${list}) VALUES (new.${key}, ${values('new')});`
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${t}_ai AFTER INSERT ON ${src} BEGIN ${add} END;
      CREATE TRIGGER IF NOT EXISTS ${t}_au AFTER UPDATE OF ${list} ON ${src} BEGIN ${remove} ${add} END;
      CREATE TRIGGER IF NOT EXISTS ${t}_ad AFTER DELETE ON ${src} BEGIN ${remove} END;
    `)
  }
}

/** Columns of an FTS table; the same names exist in its content table. */
function ftsColumns(db: DatabaseType, ftsTable: string): string[] {
  return (db.prepare(`PRAGMA table_info(${ftsTable})`).all() as { name: string }[]).map(
    (c) => c.name
  )
}

/**
 * Index the rows above `watermark` (a variants id) in every present FTS table:
 * the rows a session inserted while the triggers were down (#559).
 */
export function indexFtsRowsAbove(db: DatabaseType, watermark: number): void {
  const secondary = new Map(SECONDARY_FTS_TABLES.map((e) => [e.ftsTable, e]))
  for (const t of detectPresentFtsTables(db)) {
    const { sourceTable: src, key } = secondary.get(t) ?? { sourceTable: 'variants', key: 'id' }
    const list = ftsColumns(db, t).join(', ')
    db.prepare(
      `INSERT INTO ${t}(rowid, ${list}) SELECT ${key}, ${list} FROM ${src} WHERE ${key} > ?`
    ).run(watermark)
  }
}

/** Run the FTS5 `('rebuild')` command on every present FTS table. */
export function rebuildAllFtsIndexes(db: DatabaseType): void {
  const present = detectPresentFtsTables(db)
  for (const ftsTable of present) {
    db.exec(`INSERT INTO ${ftsTable}(${ftsTable}) VALUES('rebuild')`)
  }
}
