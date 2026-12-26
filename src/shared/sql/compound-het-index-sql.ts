/**
 * The compound-het index of the cohort, shared by SQLite and PostgreSQL.
 *
 * A compound het pairs two variants of one gene in one person, both among the rows
 * that pass every other filter, so its answer cannot be stored. What can be is who
 * carries what: `compound_het_carriers` has one row per summary row, gene of the
 * carrier's row and block of {@link SLOTS_PER_WORD} slots, and each slot is one bit:
 *
 * - `het`: the case of the slot is het there (slots of a case alone, `group_id` 0);
 * - `paternal` / `maternal`: the child inherited it from that parent (slots of a child
 *   in one family), by the rule of `compoundHetPairIdsSql`.
 *
 * A gene then has a pair in every slot whose bit is set twice, or once on each side:
 * a few hundred thousand rows for a million carriers, whatever the filters.
 *
 * `compound_het_slots` says whose bit it is. Triggers on both backends note every change
 * of a case or a family in `compound_het_changes`, and that the summary was written anew,
 * whichever program or version does it. A background job then fills the slots again. A
 * search reads the index only when there is no such note and every slot it needs is in use
 * ({@link compoundHetGapSql}), and the carriers themselves otherwise.
 *
 * The SQL of that job is in ./compound-het-fill-sql.ts.
 *
 * `twin`: the summary has the same variant under another type. A case may have both,
 * and they are one variant: such rows are first put together.
 */
import { isTrioMode } from '../types/inheritance'
import type { SqlDialect } from './chromosome-order'
import { membersReadySql } from './inheritance-sql'

export const COMPOUND_HET_SLOTS = 'compound_het_slots'
export const COMPOUND_HET_CARRIERS = 'compound_het_carriers'
export const COMPOUND_HET_CHANGES = 'compound_het_changes'
/** Stages of a slot: its variants are being read, all are read, and searches may use it. */
export const [SLOT_FILLING, SLOT_FILLED, SLOT_IN_USE] = [0, 1, 2]
/** 32, not 64: the bits stay exact in a JavaScript number, and PostgreSQL counts in the upper half. */
const SLOTS_PER_WORD = 32

export const COMPOUND_HET_MODES = ['compound_het', 'candidate_compound_het'] as const
export type CompoundHetMode = (typeof COMPOUND_HET_MODES)[number]

export function compoundHetModes(modes: readonly string[] | undefined): CompoundHetMode[] {
  return COMPOUND_HET_MODES.filter((mode) => modes?.includes(mode) === true)
}

export interface CompoundHetTables {
  dialect: SqlDialect
  /** The (schema-qualified) name of a table or function. */
  table: (name: string) => string
}

export const wordOf = (slot: string): string => `${slot} / ${SLOTS_PER_WORD}`
export const bitOf = (slot: string, dialect: SqlDialect): string =>
  `(${dialect === 'postgres' ? '1::bigint' : '1'} << (${slot} % ${SLOTS_PER_WORD}))`
/** The id of a summary row: PostgreSQL has a column for it, SQLite its rowid. */
export const summaryIdSql = (alias: string, dialect: SqlDialect): string =>
  `${alias}.${dialect === 'postgres' ? 'id' : 'rowid'}`
export const bitOr = ({ dialect }: CompoundHetTables, bits: string): string =>
  `${dialect === 'postgres' ? 'bit_or' : 'bits_or'}(${bits})`
/** The bits set in at least two rows. */
const bitsTwice = ({ dialect, table }: CompoundHetTables, bits: string): string =>
  `${dialect === 'postgres' ? table('bits_twice') : 'bits_twice'}(${bits})`

export const SAME_LOCUS = (a: string, b: string): string =>
  `${a}.chr = ${b}.chr AND ${a}.pos = ${b}.pos AND ${a}.ref = ${b}.ref AND ${a}.alt = ${b}.alt`
/** The slots a complete index has: `case_id`, and `group_id` for a child with both parents. */
export function wantedSlotsSql({ table }: CompoundHetTables, mode: CompoundHetMode): string {
  if (!isTrioMode(mode)) {
    return `SELECT c.id AS case_id, 0 AS group_id FROM ${table('cases')} c
        WHERE c.import_status = 'ready'`
  }
  const members = table('analysis_group_members')
  const parent = (role: string): string => `EXISTS (
            SELECT 1 FROM ${members} p WHERE p.group_id = fam.group_id AND p.role = '${role}'
          )`
  return `SELECT fam.case_id, fam.group_id FROM ${members} fam
        JOIN ${table('cases')} c ON c.id = fam.case_id AND c.import_status = 'ready'
        WHERE (fam.role = 'proband' OR (fam.role = 'sibling' AND fam.affected_status = 'affected'))
          AND ${parent('father')} AND ${parent('mother')}
          AND ${membersReadySql({ members, cases: table('cases'), groupParam: 'fam.group_id' })}`
}

/** The slots of `mode` that are not in use, once those of changed cases and families are gone. */
function missingSlotsSql(tables: CompoundHetTables, mode: CompoundHetMode): string {
  return `SELECT 1 FROM (${wantedSlotsSql(tables, mode)}) w
      WHERE NOT EXISTS (
        SELECT 1 FROM ${tables.table(COMPOUND_HET_SLOTS)} sl
        WHERE sl.case_id = w.case_id AND sl.group_id = w.group_id AND sl.stage = ${SLOT_IN_USE}
      )`
}

/**
 * One row: `gap`, whether a change is not in the index yet, a slot of `modes` is not in
 * use or an old one still has bits, and `twins`, whether any row has one.
 */
export function compoundHetGapSql(
  tables: CompoundHetTables,
  modes: readonly CompoundHetMode[]
): string {
  const { table } = tables
  const missing = modes.map((mode) => `OR EXISTS (${missingSlotsSql(tables, mode)})`)
  return `SELECT EXISTS (SELECT 1 FROM ${table(COMPOUND_HET_CHANGES)})
      OR EXISTS (SELECT 1 FROM ${table(COMPOUND_HET_SLOTS)} WHERE case_id IS NULL)
      ${missing.join(' ')} AS gap,
      EXISTS (SELECT 1 FROM ${table(COMPOUND_HET_CARRIERS)} WHERE twin = 1) AS twins`
}

export interface CompoundHetSearch extends CompoundHetTables {
  /** The selected family, as SQL; every family without. */
  group?: string
  /** Some row has a twin ({@link compoundHetGapSql}). */
  twins: boolean
  /** The summary rows `cvs` that pass every other filter; binds on every call. */
  summaryRows: () => { from: string; conditions: string[] }
  /**
   * The het carrier rows `cv` that pass them and `condition`, when a filter asks about the carrier itself
   * (QUALIFYING_ROW_COLUMNS and `summary_id`); binds on every call.
   */
  carrierRows?: (condition?: string) => string
  /** That filter alone decides: no other keeps few of the summary rows. */
  carrierAlone?: boolean
  /** PostgreSQL: gets the CTEs that the ids need in the WITH of the whole statement. */
  ctes?: string[]
}

/**
 * FROM and WHERE of the index rows `b` with `bits`, of the summary rows `f` that pass the
 * other filters. SQLite keeps the order of a CROSS JOIN: one pass over the index, in the
 * order of its genes.
 */
function indexRowsSql(search: CompoundHetSearch, bits: string, condition = ''): string {
  const { from, conditions } = search.summaryRows()
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return `${search.table(COMPOUND_HET_CARRIERS)} b
          CROSS JOIN (SELECT ${summaryIdSql('cvs', search.dialect)} AS id, cvs.chr, cvs.pos, cvs.ref, cvs.alt
                FROM ${from} ${where}) f
          WHERE ${bits} <> 0 AND f.id = b.summary_id${condition}`
}

/**
 * JOIN of the genes with their bits, `g`, to the index rows `b`. PostgreSQL gets them as
 * arrays from a CTE of the whole statement: only so may its workers share what follows.
 */
function genesJoinSql(search: CompoundHetSearch, sides: readonly string[], genes: string): string {
  const { ctes } = search
  const on = 'g.gene_symbol = b.gene_symbol AND g.word = b.word'
  if (ctes === undefined) return `JOIN (${genes}) g ON ${on}`
  const name = 'compound_het_genes'
  const columns = ['gene_symbol', 'word', ...sides]
  ctes.push(`${name} AS MATERIALIZED (${genes})`)
  const arrays = columns.map((column) => `ARRAY(SELECT ${column} FROM ${name})`)
  return `JOIN unnest(${arrays.join(', ')}) AS g(${columns.join(', ')}) ON ${on}`
}

/** The bits of the selected family in each block, `m`; empty without one. */
function familyBlocksSql(search: CompoundHetSearch): string {
  if (search.group === undefined) return ''
  return `JOIN (
            SELECT ${wordOf('sl.slot')} AS word, ${bitOr(search, bitOf('sl.slot', search.dialect))} AS bits
            FROM ${search.table(COMPOUND_HET_SLOTS)} sl WHERE sl.group_id = ${search.group}
            GROUP BY ${wordOf('sl.slot')}
          ) m ON m.word = g.word`
}

function candidateIdsSql(search: CompoundHetSearch): string {
  const rows = (condition: string): string =>
    `SELECT b.gene_symbol, b.word, b.het FROM ${indexRowsSql(search, 'b.het', condition)}`
  const twins = (): string => `
          UNION ALL
          SELECT b.gene_symbol, b.word, ${bitOr(search, 'b.het')} AS het
          FROM ${indexRowsSql(search, 'b.het', ' AND b.twin = 1')}
          GROUP BY b.gene_symbol, b.word, f.chr, f.pos, f.ref, f.alt`
  const source = search.twins ? `${rows(' AND b.twin = 0')}${twins()}` : rows('')
  return `SELECT b.summary_id FROM ${search.table(COMPOUND_HET_CARRIERS)} b
        ${genesJoinSql(
          search,
          ['het'],
          `SELECT r.gene_symbol, r.word, ${bitsTwice(search, 'r.het')} AS het
          FROM (${source}) r GROUP BY r.gene_symbol, r.word`
        )}
        WHERE b.het & g.het <> 0`
}

function trioIdsSql(search: CompoundHetSearch): string {
  const pairs = '((b.paternal & g.maternal) | (b.maternal & g.paternal))'
  return `SELECT b.summary_id FROM ${search.table(COMPOUND_HET_CARRIERS)} b
        ${genesJoinSql(
          search,
          ['paternal', 'maternal'],
          `SELECT b.gene_symbol, b.word, ${bitOr(search, 'b.paternal')} AS paternal,
            ${bitOr(search, 'b.maternal')} AS maternal
          FROM ${indexRowsSql(search, '(b.paternal | b.maternal)')}
          GROUP BY b.gene_symbol, b.word`
        )}
        ${familyBlocksSql(search)}
        WHERE ${search.group === undefined ? pairs : `${pairs} & m.bits`} <> 0`
}

/** {@link candidateIdsSql} among `carrierRows`: they say themselves who is het where. */
function candidateIdsOfRowsSql({ twins }: CompoundHetSearch, carrierRows: string): string {
  const variant = twins ? ['pos', 'chr', 'ref', 'alt'] : ['summary_id']
  const differs = variant.map((c) => `MIN(q.${c}) <> MAX(q.${c})`)
  return `SELECT h.summary_id FROM (
          WITH q AS MATERIALIZED ${carrierRows}
          SELECT q.summary_id FROM q JOIN (
            SELECT q.case_id, q.gene_symbol FROM q GROUP BY q.case_id, q.gene_symbol
            HAVING ${differs.join(' OR ')}
          ) g ON g.case_id = q.case_id AND g.gene_symbol = q.gene_symbol
        ) h`
}

/** {@link trioIdsSql} among `carrierRows`: the index says only from whom each is. */
function trioIdsOfRowsSql(
  search: CompoundHetSearch,
  carrierRows: (condition: string) => string
): string {
  const { dialect, table } = search
  const group = search.group === undefined ? 'sl.group_id <> 0' : `sl.group_id = ${search.group}`
  // PostgreSQL knows an array before it reads the carriers: no filter on other cases' rows.
  const children = `SELECT sl.case_id FROM ${table(COMPOUND_HET_SLOTS)} sl WHERE ${group}`
  const rows = carrierRows(
    `cv.case_id ${dialect === 'postgres' ? `= ANY(ARRAY(${children}))` : `IN (${children})`}`
  )
  // PostgreSQL expects a single row of a filter on INFO, and would look for the carriers of
  // each summary row in turn. On its own, the filter is quick. Any other filter, or one
  // family, may leave little to read: there the join decides.
  const onItsOwn =
    dialect === 'postgres' && search.carrierAlone === true && search.group === undefined
  const [before, q] = onItsOwn ? [`WITH q AS MATERIALIZED ${rows}`, 'q'] : ['', `${rows} q`]
  const has = (side: string): string =>
    `CASE WHEN b.${side} & ${bitOf('sl.slot', dialect)} <> 0 THEN 1 ELSE 0 END AS ${side}`
  return `SELECT o.summary_id FROM (
          SELECT t.*,
            MAX(t.paternal) OVER (PARTITION BY t.slot, t.gene_symbol) AS any_paternal,
            MAX(t.maternal) OVER (PARTITION BY t.slot, t.gene_symbol) AS any_maternal
          FROM (
            ${before}
            SELECT b.summary_id, b.gene_symbol, sl.slot, ${has('paternal')}, ${has('maternal')}
            FROM ${q}
            JOIN ${table(COMPOUND_HET_SLOTS)} sl
              ON sl.case_id = q.case_id AND ${group}
            JOIN ${table(COMPOUND_HET_CARRIERS)} b
              ON b.summary_id = q.summary_id
             AND b.gene_symbol = q.gene_symbol AND b.word = ${wordOf('sl.slot')}
          ) t
          WHERE t.paternal + t.maternal > 0
        ) o
        WHERE (o.paternal = 1 AND o.any_maternal = 1) OR (o.maternal = 1 AND o.any_paternal = 1)`
}

/**
 * Ids ({@link summaryIdSql}) of the summary rows with a carrier that `modes` match, with
 * duplicates. They need not pass the other filters on the summary row: apply those too.
 */
export function compoundHetSummaryIdsSql(
  search: CompoundHetSearch,
  modes: readonly CompoundHetMode[]
): string {
  const { carrierRows } = search
  // A child with one variant from each parent has two in the gene: a candidate as well.
  if (modes.includes('candidate_compound_het')) {
    return carrierRows === undefined
      ? candidateIdsSql(search)
      : candidateIdsOfRowsSql(search, carrierRows())
  }
  return carrierRows === undefined ? trioIdsSql(search) : trioIdsOfRowsSql(search, carrierRows)
}
