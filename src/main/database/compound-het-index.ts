/**
 * The compound-het index of the cohort on SQLite (shared/sql/compound-het-index-sql.ts):
 * whether a search can use it, and filling it. The rebuild worker fills it in the
 * background (`fillCompoundHetIndex`); the triggers of schema v65 note what is outdated.
 *
 * It knows a summary row by its rowid. A trigger notes when rows are deleted and written
 * again; ./compound-het-anchor.ts tells when SQLite has numbered them anew.
 *
 * Runs in worker threads as well: no MainLogger / Electron imports.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { RESET_COMPOUND_HET_INDEX_SQL } from '../../shared/sql/cohort-summary-rebuild'
import {
  compoundHetFillSql,
  forgetSlotsSql,
  forgottenBitsSql,
  freeSlotNumbers,
  gapSizeSql,
  nextBatch,
  partEndSql,
  twinSummaryIdsSql,
  unfilledSlotsSql,
  type CompoundHetGap,
  type CompoundHetStep,
  type StepSize,
  type UnfilledSlot
} from '../../shared/sql/compound-het-fill-sql'
import {
  compoundHetGapSql,
  COMPOUND_HET_MODES,
  compoundHetModes,
  SLOT_FILLED,
  SLOT_FILLING,
  SLOT_IN_USE,
  type CompoundHetTables
} from '../../shared/sql/compound-het-index-sql'
import {
  compoundHetWindowSize,
  windowFillsPage,
  windowGenesSql,
  windowSampleSql,
  type CompoundHetIndexRead
} from '../../shared/sql/compound-het-window-sql'
import { asksInfoOfAll, type CohortCarrierWhere } from '../../shared/sql/cohort-carrier-filter-sql'
import {
  COHORT_KEYSET_INDEX,
  cohortKeysetOrderByClause,
  isCohortKeysetSort
} from '../../shared/sql/cohort-keyset'
import type { CohortSearchParams } from '../../shared/types/cohort'
import { COHORT_SUMMARY_WITH_FREQUENCY_FROM } from './cohort-frequency-sql'
import { anchorHolds, setAnchor } from './compound-het-anchor'
import { isImportSessionOpen } from './cohort-summary-case-add'
import { isCohortSummaryStale } from './cohort-summary-case-removal'

const TABLES: CompoundHetTables = { dialect: 'sqlite', table: (name) => name }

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

/**
 * The page of `params` from the beginning of the index (compound-het-window-sql.ts), or
 * undefined when it is not found there. `read` reads the search as `step` says, and
 * `sample` gives its parts for that step.
 */
export function readCompoundHetPage<Page extends { rows: object[] }>(
  db: DatabaseType,
  params: CohortSearchParams,
  read: (count: number, from: number, step: CompoundHetIndexRead['step']) => Page,
  sample: () => { whereClause: string; paramsArray: unknown[]; carriers: CohortCarrierWhere }
): Page | undefined {
  const size = compoundHetWindowSize(params)
  if (size === null) return undefined
  const { whereClause, paramsArray, carriers } = sample()
  const { sort_by: sortBy = 'carrier_count', sort_order: order = 'desc' } = params
  const inOrder = isCohortKeysetSort(sortBy, order)
  const orderBy = inOrder ? cohortKeysetOrderByClause('cvs', 'sqlite') : ''
  // The index of this order has the build and the type as well. SQLite would sort the summary.
  const summary =
    inOrder && asksInfoOfAll(params)
      ? `cohort_variant_summary cvs INDEXED BY ${COHORT_KEYSET_INDEX}`
      : COHORT_SUMMARY_WITH_FREQUENCY_FROM
  const from = `${summary} ${whereClause} ${orderBy}`
  const sampleSql = windowSampleSql('cvs.rowid', from, carriers.sample ?? '')
  const found = db.prepare(sampleSql).get(...paramsArray) as Record<string, unknown>
  if (!windowFillsPage(found)) return undefined

  const rows = read(size, 0, 'window').rows as Array<{ summary_id: number }>
  const ids = rows.map((row) => row.summary_id)
  const genes = db.prepare(windowGenesSql(TABLES, '?')).pluck().all(JSON.stringify(ids))
  const limit = params.limit ?? 50
  const page = read(limit, params.offset ?? 0, { ids, genes: genes as string[] })
  return page.rows.length < limit && ids.length === size ? undefined : page
}

/** The summary can be indexed, and something is missing. */
export function compoundHetIndexNeedsFill(db: DatabaseType): boolean {
  const summary = db.prepare('SELECT 1 FROM cohort_variant_summary LIMIT 1').get()
  if (summary === undefined || isCohortSummaryStale(db) || isImportSessionOpen(db)) return false
  return readableCompoundHetIndex(db, COMPOUND_HET_MODES) === null
}

/** What is not in the index; null: nothing is missing, or it must wait. */
export function compoundHetGap(db: DatabaseType): CompoundHetGap | null {
  if (!compoundHetIndexNeedsFill(db)) return null
  const size = db.prepare(gapSizeSql(TABLES)).get() as { rows_left: number; rows_in_all: number }
  return { rowsLeft: size.rows_left, rowsInAll: size.rows_in_all }
}

const exists = (db: DatabaseType, from: string): boolean =>
  db.prepare(`SELECT 1 FROM ${from} LIMIT 1`).get() !== undefined

/** Forgets what is outdated: the slots of changed cases and families, or everything. */
function forgetChanged(db: DatabaseType): void {
  if (!anchorHolds(db) || exists(db, 'compound_het_changes WHERE case_id < 0')) {
    db.exec(RESET_COMPOUND_HET_INDEX_SQL)
  } else {
    db.exec(forgetSlotsSql(TABLES, 'compound_het_changes'))
  }
  db.exec('DELETE FROM compound_het_changes')
}

/**
 * Takes the bits of forgotten slots off the next genes of the index; after the last one, the
 * slots themselves. `filled_chr` of such a slot is the gene that it has reached.
 */
function removeForgotten(db: DatabaseType, rows: number): void {
  const forgotten = 'compound_het_slots WHERE case_id IS NULL'
  const isNew = exists(db, `${forgotten} AND filled_chr IS NULL`)
  const after = isNew
    ? null
    : (db.prepare(`SELECT MIN(filled_chr) FROM ${forgotten}`).pluck().get() as string)
  const part = after === null ? '1 = 1' : 'b.gene_symbol > @after'
  const to = db
    .prepare(
      `SELECT b.gene_symbol FROM compound_het_carriers b WHERE ${part}
       ORDER BY b.gene_symbol LIMIT 1 OFFSET ${rows - 1}`
    )
    .pluck()
    .get(after === null ? {} : { after }) as string | undefined
  const genes = `${part}${to === undefined ? '' : ' AND b.gene_symbol <= @to'}`
  const bound = { ...(after === null ? {} : { after }), ...(to === undefined ? {} : { to }) }
  db.prepare(
    `UPDATE compound_het_carriers AS b SET het = b.het & ~f.bits,
       paternal = b.paternal & ~f.bits, maternal = b.maternal & ~f.bits
     FROM (${forgottenBitsSql(TABLES)}) f
     WHERE ${genes} AND f.word = b.word AND (b.het | b.paternal | b.maternal) & f.bits <> 0`
  ).run(bound)
  db.prepare(
    `DELETE FROM compound_het_carriers AS b WHERE ${genes} AND het | paternal | maternal = 0`
  ).run(bound)
  if (to === undefined) db.exec(`DELETE FROM ${forgotten}`)
  else db.prepare(`UPDATE compound_het_slots SET filled_chr = ? WHERE case_id IS NULL`).run(to)
}

/** Reads the next variants into the index, small cases together. */
function readVariants(db: DatabaseType, size: StepSize) {
  const batch = nextBatch(db.prepare(unfilledSlotsSql(TABLES)).all() as UnfilledSlot[], size)
  const [first] = batch.slots
  const locus = { afterChr: first.filled_chr, afterPos: first.filled_pos }
  const after = first.filled_chr === null ? null : '@afterChr, @afterPos'
  const end =
    batch.variants === null
      ? undefined
      : (db
          .prepare(partEndSql('variants v WHERE v.case_id = @caseId', after, batch.variants))
          .get({ ...locus, caseId: first.case_id }) as { chr: string; pos: number } | undefined)
  const taken = db.prepare('SELECT slot FROM compound_het_slots').pluck().all() as number[]
  const free = freeSlotNumbers(taken, batch.slots.length)
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS compound_het_targets
      (slot INTEGER PRIMARY KEY, case_id INTEGER, group_id INTEGER);
    DELETE FROM temp.compound_het_targets;`)
  const addTarget = db.prepare('INSERT INTO temp.compound_het_targets VALUES (?, ?, ?)')
  batch.slots.forEach((slot, i) => addTarget.run(slot.slot ?? free[i], slot.case_id, slot.group_id))
  const to = end === undefined ? null : '@toChr, @toPos'
  db.prepare(
    `INSERT INTO compound_het_carriers (summary_id, gene_symbol, word, het, paternal, maternal)
     ${compoundHetFillSql(TABLES, 'temp.compound_het_targets', { after, to })}
     ON CONFLICT (gene_symbol, word, summary_id) DO UPDATE SET
       het = het | excluded.het, paternal = paternal | excluded.paternal,
       maternal = maternal | excluded.maternal`
  ).run({ ...locus, toChr: end?.chr, toPos: end?.pos })
  db.prepare(
    `INSERT OR REPLACE INTO compound_het_slots (slot, case_id, group_id, stage, filled_chr, filled_pos)
     SELECT slot, case_id, group_id, ?, ?, ? FROM temp.compound_het_targets`
  ).run(end === undefined ? SLOT_FILLED : SLOT_FILLING, end?.chr ?? null, end?.pos ?? null)
  setAnchor(db)
  // The last part of a slot may be small: how long it takes says nothing.
  return batch.variants !== null && end === undefined ? undefined : batch
}

type IndexKey = [gene: string, word: number, summaryId: number]

/** Index rows with a twin that are not marked: all of them, or one more than `rows`. */
function findTwins(db: DatabaseType, rows: number): IndexKey[] {
  const ids = new Set<number>()
  let after: string | null = null
  for (let from: object = {}, isLast = false; !isLast;) {
    const endSql = partEndSql('cohort_variant_summary v WHERE 1 = 1', after, rows)
    const end = db.prepare(endSql).get(from) as { chr: string; pos: number } | undefined
    isLast = end === undefined
    const to = isLast ? null : '@toChr, @toPos'
    const bound = isLast ? from : { ...from, toChr: end!.chr, toPos: end!.pos }
    const found = db.prepare(twinSummaryIdsSql(TABLES, { after, to })).pluck().all(bound)
    for (const id of found as number[]) ids.add(id)
    from = { afterChr: end?.chr, afterPos: end?.pos }
    after = '@afterChr, @afterPos'
  }
  if (ids.size === 0) return []
  const unmarked = db
    .prepare('SELECT gene_symbol, word, summary_id FROM compound_het_carriers WHERE twin = 0')
    .raw()
  const keys: IndexKey[] = []
  for (const key of unmarked.iterate() as IterableIterator<IndexKey>) {
    if (ids.has(key[2]) && keys.push(key) > rows) break
  }
  return keys
}

/** Marks the twins, and takes the filled slots into use. */
function finish(db: DatabaseType, twins: readonly IndexKey[], rows: number): void {
  const mark = db.prepare(
    'UPDATE compound_het_carriers SET twin = 1 WHERE gene_symbol = ? AND word = ? AND summary_id = ?'
  )
  for (const key of twins) mark.run(...key)
  if (twins.length > rows) return
  db.exec(`UPDATE compound_het_slots SET stage = ${SLOT_IN_USE}
    WHERE stage = ${SLOT_FILLED} AND case_id IS NOT NULL`)
}

type Kind = 'changed' | 'forgotten' | 'unfilled' | 'filled'

function nextKind(db: DatabaseType): Kind | null {
  if (!compoundHetIndexNeedsFill(db)) return null
  if (exists(db, 'compound_het_changes') || !(anchorHolds(db) || isEmpty(db))) return 'changed'
  if (exists(db, 'compound_het_slots WHERE case_id IS NULL')) return 'forgotten'
  return exists(db, `(${unfilledSlotsSql(TABLES)})`) ? 'unfilled' : 'filled'
}

const isEmpty = (db: DatabaseType): boolean =>
  !exists(db, 'compound_het_slots') && !exists(db, 'compound_het_carriers')

/**
 * One step of filling the index (compound-het-fill-sql.ts), in the write transaction that
 * `locked` opens for it. What takes long in a large cohort is read before.
 */
export async function fillCompoundHetIndexStep(
  db: DatabaseType,
  size: StepSize,
  locked: (work: () => void) => Promise<unknown>
): Promise<CompoundHetStep> {
  const planned = nextKind(db)
  if (planned === null) return { done: true }
  const twins = planned === 'filled' ? findTwins(db, size.rows) : []
  let step: CompoundHetStep = { done: false }
  await locked(() => {
    const start = performance.now()
    const kind = nextKind(db)
    if (kind === 'changed') forgetChanged(db)
    else if (kind === 'forgotten') removeForgotten(db, size.rows)
    else if (kind === 'unfilled') {
      const batch = readVariants(db, size)
      if (batch !== undefined) {
        step = { done: false, stored: { batch, lockedMs: performance.now() - start } }
      }
    } else if (kind === 'filled' && planned === 'filled') finish(db, twins, size.rows)
  })
  return step
}
