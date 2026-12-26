import type { Database as DatabaseType, Statement } from 'better-sqlite3-multiple-ciphers'
import type { ColumnFilterMeta } from '../../shared/types/column-filters'
import { withOfferedValues } from '../../shared/config'
import { NUMERIC_COLUMN_FILTER_KEYS } from '../../shared/filters/column-filter-validation'
import { BASE_SORTABLE_COLUMNS } from './VariantFilterBuilder'
import { VARIANT_EDIT_STAMP_KEY } from '../../shared/sql/cohort-summary-rebuild'
import { comparedColumnSql, UNSIGNED_COLUMN_KEYS } from '../../shared/sql/unsigned-columns'
import { isExtensionColumnKey, resolveExtensionColumnKey } from './variant-extension-registry'

export const COMPUTED_COLUMNS = new Set(['internal_af'])

const REAL_COLUMN_KEYS = new Set(['gnomad_af', 'cadd', 'qual', 'hpo_sim_score'])
const caseStampStatements = new WeakMap<DatabaseType, Statement>()

/**
 * Token that moves whenever a case's variant rows may have changed.
 *
 * Other connections: rows are only ever added with a higher id (AUTOINCREMENT)
 * or removed from the top (an undone append), so the case's highest variant id
 * tells; an edit in place moves VARIANT_EDIT_STAMP_KEY. Not `PRAGMA
 * data_version`: any commit moves it, and a star or an audit entry made every
 * pool worker rescan the case (0.3 s at 70,000 variants, far more on a genome).
 *
 * This connection: `total_changes()`, which also catches direct SQL. The pool
 * workers that serve reads are `query_only`, so it stands still there.
 */
export function getCaseStamp(db: DatabaseType, caseId: number, mutationSeq: number): string {
  let statement = caseStampStatements.get(db)
  if (statement === undefined) {
    statement = db
      .prepare(
        `SELECT total_changes(),
           (SELECT MAX(id) FROM variants WHERE case_id = ?),
           (SELECT value FROM cohort_summary_meta WHERE key = '${VARIANT_EDIT_STAMP_KEY}')`
      )
      .raw(true)
    caseStampStatements.set(db, statement)
  }
  return [...(statement.get(caseId) as unknown[]), mutationSeq].join(':')
}

export function computeAllColumnMetas(db: DatabaseType, caseId: number): ColumnFilterMeta[] {
  const DISTINCT_THRESHOLD = 50
  const DISTINCT_CAP = DISTINCT_THRESHOLD + 1
  // Exclude computed columns (e.g. internal_af) which don't exist as physical table columns
  const columns = Object.entries(BASE_SORTABLE_COLUMNS).filter(
    ([key]) => !COMPUTED_COLUMNS.has(key)
  )

  const colCount = columns.length
  const isNumericFlags = columns.map(([key]) => NUMERIC_COLUMN_FILTER_KEYS.has(key))
  const isRealFlags = columns.map(([key]) => REAL_COLUMN_KEYS.has(key))
  const isUnsignedFlags = columns.map(([key]) => UNSIGNED_COLUMN_KEYS.has(key))
  const distinctSets: Set<string>[] = columns.map(() => new Set<string>())
  const overflowed = new Uint8Array(colCount)
  const mins: (number | undefined)[] = new Array<number | undefined>(colCount).fill(undefined)
  const maxs: (number | undefined)[] = new Array<number | undefined>(colCount).fill(undefined)

  // Single table scan via raw tuple iterator (F-24): avoids 22 COUNT(DISTINCT)
  // SQLite B-tree sorters + N-way UNION ALL rescans, with O(51) bounded memory
  // per column so 4-5M-variant WGS cases never blow up V8 heap.
  const selectSql = columns.map(([, sqlCol]) => `"${sqlCol}"`).join(', ')
  const stmt = db.prepare(`SELECT ${selectSql} FROM variants WHERE case_id = ?`).raw(true)
  for (const row of stmt.iterate(caseId) as IterableIterator<unknown[]>) {
    for (let i = 0; i < colCount; i++) {
      const val = row[i]
      if (val === null || val === undefined) continue
      if (overflowed[i] === 0) {
        const textVal =
          typeof val === 'number' && isRealFlags[i] && Number.isInteger(val)
            ? `${val}.0`
            : String(val)
        const set = distinctSets[i]
        set.add(textVal)
        if (set.size >= DISTINCT_CAP) {
          overflowed[i] = 1
        }
      }
      if (isNumericFlags[i]) {
        const rawNum = typeof val === 'number' ? val : Number(val)
        if (Number.isFinite(rawNum)) {
          const num = isUnsignedFlags[i] ? Math.abs(rawNum) : rawNum
          const curMin = mins[i]
          const curMax = maxs[i]
          if (curMin === undefined || num < curMin) mins[i] = num
          if (curMax === undefined || num > curMax) maxs[i] = num
        }
      }
    }
  }

  const meta: ColumnFilterMeta[] = new Array<ColumnFilterMeta>(colCount)
  for (let i = 0; i < colCount; i++) {
    const [key] = columns[i]
    const isNumeric = isNumericFlags[i]
    const distinct = distinctSets[i]
    const distinctCount = overflowed[i] === 1 ? DISTINCT_CAP : distinct.size
    const entry: ColumnFilterMeta = {
      key,
      dataType: isNumeric ? 'numeric' : 'text',
      distinctCount
    }
    if (isNumeric) {
      entry.min = mins[i]
      entry.max = maxs[i]
    }
    if (distinctCount > 0 && distinctCount <= DISTINCT_THRESHOLD) {
      entry.distinctValues = Array.from(distinct).sort((a, b) => a.localeCompare(b))
    }
    meta[i] = entry
  }

  return meta.map(withOfferedValues)
}

export function computeColumnMeta(
  db: DatabaseType,
  scope: { caseId: number } | { caseIds: number[] },
  columnKey: string
): ColumnFilterMeta {
  if (isExtensionColumnKey(columnKey)) {
    return computeExtensionColumnMeta(db, scope, columnKey)
  }
  return computeBaseColumnMeta(db, scope, columnKey)
}

function computeBaseColumnMeta(
  db: DatabaseType,
  scope: { caseId: number } | { caseIds: number[] },
  columnKey: string
): ColumnFilterMeta {
  const sqlCol = BASE_SORTABLE_COLUMNS[columnKey]
  if (sqlCol === undefined || COMPUTED_COLUMNS.has(columnKey)) {
    return { key: columnKey, dataType: 'text', distinctCount: 0 }
  }

  const DISTINCT_THRESHOLD = 50
  const isNumeric = NUMERIC_COLUMN_FILTER_KEYS.has(columnKey)
  const caseIds = 'caseId' in scope ? [scope.caseId] : scope.caseIds
  if (caseIds.length === 0) {
    return {
      key: columnKey,
      dataType: isNumeric ? 'numeric' : 'text',
      distinctCount: 0
    }
  }
  const placeholders = caseIds.map(() => '?').join(', ')

  const aggParts = [`COUNT(DISTINCT "${sqlCol}") AS distinctCount`]
  if (isNumeric) {
    const compared = comparedColumnSql(columnKey, `"${sqlCol}"`)
    aggParts.push(`MIN(${compared}) AS min`, `MAX(${compared}) AS max`)
  }
  const aggSql = `SELECT ${aggParts.join(', ')} FROM variants WHERE case_id IN (${placeholders})`
  const aggRow = db.prepare(aggSql).get(...caseIds) as {
    distinctCount: number | null
    min?: number | null
    max?: number | null
  }

  const entry: ColumnFilterMeta = {
    key: columnKey,
    dataType: isNumeric ? 'numeric' : 'text',
    distinctCount: aggRow.distinctCount ?? 0
  }
  if (isNumeric) {
    entry.min = aggRow.min ?? undefined
    entry.max = aggRow.max ?? undefined
  }

  if (entry.distinctCount > 0 && entry.distinctCount <= DISTINCT_THRESHOLD) {
    // SAFETY: sqlCol comes from hardcoded BASE_SORTABLE_COLUMNS
    const valRows = db
      .prepare(
        `SELECT DISTINCT CAST("${sqlCol}" AS TEXT) AS v
         FROM variants
         WHERE case_id IN (${placeholders}) AND "${sqlCol}" IS NOT NULL
         ORDER BY "${sqlCol}"`
      )
      .all(...caseIds) as { v: string }[]
    entry.distinctValues = valRows.map((r) => r.v)
  }

  return withOfferedValues(entry)
}

function computeExtensionColumnMeta(
  db: DatabaseType,
  scope: { caseId: number } | { caseIds: number[] },
  columnKey: string
): ColumnFilterMeta {
  const resolved = resolveExtensionColumnKey(columnKey)
  if (resolved === null) {
    return { key: columnKey, dataType: 'text', distinctCount: 0 }
  }
  const DISTINCT_THRESHOLD = 50
  const { def, column, columnDef } = resolved
  const caseIds = 'caseId' in scope ? [scope.caseId] : scope.caseIds
  if (caseIds.length === 0) {
    const type = columnDef.kind === 'number' ? 'numeric' : 'text'
    return { key: columnKey, dataType: type, distinctCount: 0 }
  }
  const placeholders = caseIds.map(() => '?').join(', ')
  // Driven from the small extension table (CROSS JOIN fixes the loop order),
  // each row's case looked up by primary key (#560).
  const scoped = `FROM ${def.table} e CROSS JOIN variants v ON v.id = e.variant_id
         WHERE v.case_id IN (${placeholders})`

  if (columnDef.kind === 'number') {
    const row = db
      .prepare(
        `SELECT MIN(e."${column}") AS min, MAX(e."${column}") AS max, COUNT(DISTINCT e."${column}") AS distinctCount ${scoped}`
      )
      .get(...caseIds) as { min: number | null; max: number | null; distinctCount: number }
    return {
      key: columnKey,
      dataType: 'numeric',
      distinctCount: row.distinctCount ?? 0,
      min: row.min ?? undefined,
      max: row.max ?? undefined
    }
  }

  const countRow = db
    .prepare(`SELECT COUNT(DISTINCT e."${column}") AS distinctCount ${scoped}`)
    .get(...caseIds) as { distinctCount: number }

  const entry: ColumnFilterMeta = {
    key: columnKey,
    dataType: 'text',
    distinctCount: countRow.distinctCount ?? 0
  }

  if (entry.distinctCount > 0 && entry.distinctCount <= DISTINCT_THRESHOLD) {
    const valRows = db
      .prepare(
        `SELECT DISTINCT e."${column}" AS v ${scoped}
           AND e."${column}" IS NOT NULL
         ORDER BY e."${column}"`
      )
      .all(...caseIds) as { v: string | number | null }[]
    entry.distinctValues = valRows.map((r) => String(r.v))
  }

  return entry
}

export class VariantColumnMetaCache {
  private static readonly MAX_META_CACHE_SIZE = 50
  private readonly cache = new Map<number, { stamp: string; data: ColumnFilterMeta[] }>()
  private mutationSeq = 0

  constructor(private readonly db: DatabaseType) {}

  clear(caseId?: number): void {
    this.mutationSeq++
    if (caseId !== undefined) {
      this.cache.delete(caseId)
    } else {
      this.cache.clear()
    }
  }

  getAllColumnMetas(caseId: number): ColumnFilterMeta[] {
    const stamp = getCaseStamp(this.db, caseId, this.mutationSeq)
    const cached = this.cache.get(caseId)
    if (cached !== undefined && cached.stamp === stamp) {
      this.cache.delete(caseId)
      this.cache.set(caseId, cached)
      return cached.data
    }

    const result = computeAllColumnMetas(this.db, caseId)

    if (this.cache.size >= VariantColumnMetaCache.MAX_META_CACHE_SIZE) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey)
      }
    }
    this.cache.set(caseId, { stamp, data: result })
    return result
  }
}
