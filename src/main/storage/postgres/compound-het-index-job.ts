/**
 * The compound-het index of the cohort on PostgreSQL (shared/sql/compound-het-index-sql.ts):
 * whether a search can use it, and the job that fills it.
 *
 * The job is the only writer of the index besides the summary rebuild, and both hold the
 * summary write lock (./cohort-summary-lock.ts). Triggers (migration 0046) note changed
 * cases and families as rows of `compound_het_changes`. A batch first deletes the notes it
 * sees and forgets those slots, then reads the variants: a change it does not see yet
 * leaves its note, which outdates the slot as soon as both are committed.
 */
import type { Pool, PoolClient } from 'pg'

import {
  clearSlotsSql,
  compoundHetFillSql,
  compoundHetGapSql,
  COMPOUND_HET_CARRIERS,
  COMPOUND_HET_CHANGES,
  COMPOUND_HET_MODES,
  COMPOUND_HET_SLOTS,
  compoundHetModes,
  firstSlots,
  freeSlotNumbers,
  missingSlotsSql,
  outdatedSlotsSql,
  twinSummaryIdsSql,
  type CompoundHetTables
} from '../../../shared/sql/compound-het-index-sql'
import { fillCompoundHetIndexFor } from '../compound-het-fill'
import { tryLockSummaryForWrite } from './cohort-summary-lock'
import { summaryAwaitsRebuild } from './cohort-summary-state-sql'
import { quoteIdentifier } from './identifiers'
import { liftClientQueryTimeout, runOrDestroy } from './long-running-client'

interface ScopedPool {
  pool: Pick<Pool, 'connect'>
  schema: string
}

/** Variant rows read under one hold of the lock, and at least one case: a few seconds. */
const ROWS_PER_BATCH = 1_000_000
/** One very large case may legitimately take this long. */
const STATEMENT_TIMEOUT_MS = 30 * 60 * 1000

const tablesOf = (schema: string): CompoundHetTables => ({
  dialect: 'postgres',
  table: (name) => `${quoteIdentifier(schema)}."${name}"`
})

/** How to read the index for these modes now; null when a case or a family they need is missing. */
export async function readableCompoundHetIndex(
  client: Pick<PoolClient, 'query'>,
  schema: string,
  inheritanceModes: readonly string[] | undefined
): Promise<{ twins: boolean } | null> {
  const modes = compoundHetModes(inheritanceModes)
  if (modes.length === 0) return null
  const { rows } = await client.query<{ gap: boolean; twins: boolean }>(
    compoundHetGapSql(tablesOf(schema), modes)
  )
  return rows[0].gap ? null : { twins: rows[0].twins }
}

/**
 * For the transaction of a search with compound-het modes alone: each part reads a table
 * once and hashes it. The planner cannot tell how many rows a text or an INFO filter
 * keeps; expecting one, it would scan the index anew for every gene.
 */
export async function planCompoundHetSearch(
  client: Pick<PoolClient, 'query'>,
  inheritanceModes: readonly string[] | undefined
): Promise<void> {
  if (compoundHetModes(inheritanceModes).length !== inheritanceModes?.length) return
  await client.query(
    'SET LOCAL enable_nestloop = off; SET LOCAL enable_mergejoin = off; SET LOCAL parallel_setup_cost = 0'
  )
}

interface MissingSlot {
  case_id: string
  group_id: number
  variant_count: number
}

async function missingSlots(client: PoolClient, tables: CompoundHetTables): Promise<MissingSlot[]> {
  const missing = COMPOUND_HET_MODES.map((mode) => missingSlotsSql(tables, mode))
  const { rows } = await client.query<Record<keyof MissingSlot, string>>(
    `SELECT m.case_id, m.group_id, c.variant_count FROM (${missing.join(' UNION ALL ')}) m
       JOIN ${tables.table('cases')} c ON c.id = m.case_id ORDER BY m.case_id, m.group_id`
  )
  return rows.map((row) => ({
    case_id: row.case_id,
    group_id: Number(row.group_id),
    variant_count: Number(row.variant_count)
  }))
}

/** Forgets the slots of the cases and families noted as changed, and the notes. */
async function dropOutdated(client: PoolClient, tables: CompoundHetTables): Promise<void> {
  const carriers = tables.table(COMPOUND_HET_CARRIERS)
  const slots = tables.table(COMPOUND_HET_SLOTS)
  const { rows: changes } = await client.query<{ case_id: string; group_id: string }>(
    `DELETE FROM ${tables.table(COMPOUND_HET_CHANGES)} RETURNING case_id, group_id`
  )
  if (changes.length === 0) return
  const { rows } = await client.query<{ slot: number }>(
    outdatedSlotsSql(
      tables,
      '(SELECT * FROM unnest($1::bigint[], $2::bigint[]) AS u(case_id, group_id))'
    ),
    [changes.map((c) => c.case_id), changes.map((c) => c.group_id)]
  )
  if (rows.length === 0) return
  const outdated = [rows.map((row) => row.slot)]
  await client.query(clearSlotsSql(tables, 'SELECT unnest($1::int[]) AS slot'), outdated)
  await client.query(`DELETE FROM ${carriers} WHERE het | paternal | maternal = 0`)
  await client.query(`DELETE FROM ${slots} WHERE slot = ANY($1::int[])`, outdated)
}

/** Adds the bits of `batch` to the index, under new slot numbers. */
async function addSlots(
  client: PoolClient,
  tables: CompoundHetTables,
  batch: readonly MissingSlot[]
): Promise<void> {
  const carriers = tables.table(COMPOUND_HET_CARRIERS)
  const slots = tables.table(COMPOUND_HET_SLOTS)
  const taken = await client.query<{ slot: number }>(`SELECT slot FROM ${slots}`)
  const targets =
    '(SELECT * FROM unnest($1::int[], $2::bigint[], $3::bigint[]) AS u(slot, case_id, group_id))'
  const values = [
    freeSlotNumbers(
      taken.rows.map((row) => row.slot),
      batch.length
    ),
    batch.map((slot) => slot.case_id),
    batch.map((slot) => slot.group_id)
  ]
  await client.query(
    `CREATE TEMP TABLE compound_het_new ON COMMIT DROP AS ${compoundHetFillSql(tables, targets, 'JOIN')}`,
    values
  )
  await client.query('ANALYZE compound_het_new')
  const sameRow =
    'b.summary_id = n.summary_id AND b.word = n.word AND b.gene_symbol = n.gene_symbol'
  await client.query(
    `UPDATE ${carriers} b SET het = b.het | n.het, paternal = b.paternal | n.paternal,
       maternal = b.maternal | n.maternal
     FROM compound_het_new n WHERE ${sameRow}`
  )
  await client.query(
    `INSERT INTO ${carriers} (summary_id, gene_symbol, word, het, paternal, maternal)
     SELECT n.* FROM compound_het_new n
     WHERE NOT EXISTS (SELECT 1 FROM ${carriers} b WHERE ${sameRow})`
  )
  await client.query(
    `UPDATE ${carriers} SET twin = 1
     WHERE twin = 0 AND summary_id IN (${twinSummaryIdsSql(tables)})`
  )
  await client.query(`INSERT INTO ${slots} SELECT * FROM ${targets} t`, values)
}

/**
 * Index the next missing cases and families in one transaction. False when there is
 * nothing (more) to do now: all are there, the summary waits for its rebuild, or
 * another writer holds the lock.
 */
export async function fillCompoundHetIndexBatch(
  { pool, schema }: ScopedPool,
  maxRows = ROWS_PER_BATCH
): Promise<boolean> {
  const tables = tablesOf(schema)
  const client = await pool.connect()
  const restoreQueryTimeout = liftClientQueryTimeout(client)
  let failure: Error | undefined
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
    let more = false
    if (
      (await tryLockSummaryForWrite(client, schema)) &&
      !(await summaryAwaitsRebuild({ schema, client }))
    ) {
      // After a rebuild the statistics may say that the index is empty. PostgreSQL would then
      // compare each new row with every other, for minutes.
      await client.query('SET LOCAL enable_nestloop = off')
      await dropOutdated(client, tables)
      const missing = await missingSlots(client, tables)
      const batch = firstSlots(missing, maxRows)
      if (batch.length > 0) await addSlots(client, tables, batch)
      more = missing.length > batch.length
      if (!more) await client.query(`ANALYZE ${tables.table(COMPOUND_HET_CARRIERS)}`)
    }
    await client.query('COMMIT')
    return more
  } catch (error) {
    failure = await runOrDestroy(client, 'ROLLBACK')
    throw error
  } finally {
    restoreQueryTimeout()
    client.release(failure)
  }
}

/** The rebuild numbers the summary rows anew. It holds the lock, and the job fills the index again. */
export async function clearCompoundHetIndex(
  client: Pick<PoolClient, 'query'>,
  schema: string
): Promise<void> {
  const { table } = tablesOf(schema)
  for (const name of [COMPOUND_HET_SLOTS, COMPOUND_HET_CARRIERS]) {
    await client.query(`DELETE FROM ${table(name)}`)
  }
}

/** Before a cohort search: starts the job if a case or a family is missing (../compound-het-fill.ts). */
export async function prepareCompoundHetIndex(
  scope: ScopedPool & { pool: Pick<Pool, 'query'> },
  search: { inheritance_modes?: readonly string[] }
): Promise<void> {
  const { rows } = await scope.pool.query<{ gap: boolean }>(
    compoundHetGapSql(tablesOf(scope.schema), COMPOUND_HET_MODES)
  )
  if (rows[0]?.gap !== true) return
  await fillCompoundHetIndexFor(search, scope.schema, async (stop) => {
    while (!stop.aborted && (await fillCompoundHetIndexBatch(scope)));
  })
}
