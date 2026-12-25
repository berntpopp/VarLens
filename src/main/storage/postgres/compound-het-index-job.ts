/**
 * The compound-het index of the cohort on PostgreSQL (shared/sql/compound-het-index-sql.ts):
 * whether a search can use it, and the job that fills it (compound-het-fill-sql.ts).
 *
 * The job is the only writer of the index, one server at a time. Triggers (migration 0046)
 * note changed cases and families, and a summary with new ids, in `compound_het_changes`.
 * A step reads the variants first and then takes the summary write lock
 * (./cohort-summary-lock.ts) to store what it found, so the lock is held only for a moment.
 * If there is a note by then, it stores nothing. A change that it cannot see yet leaves its
 * note, which outdates the slot as soon as both are committed.
 */
import type { Pool, PoolClient } from 'pg'

import {
  compoundHetFillSql,
  forgetSlotsSql,
  forgottenBitsSql,
  freeSlotNumbers,
  nextBatch,
  partEndSql,
  rowsLeftSql,
  runCompoundHetSteps,
  twinSummaryIdsSql,
  unfilledSlotsSql,
  type CompoundHetBatch,
  type CompoundHetStep,
  type StepSize,
  type UnfilledSlot
} from '../../../shared/sql/compound-het-fill-sql'
import {
  compoundHetGapSql,
  COMPOUND_HET_CARRIERS,
  COMPOUND_HET_CHANGES,
  COMPOUND_HET_MODES,
  COMPOUND_HET_SLOTS,
  compoundHetModes,
  SLOT_FILLED,
  SLOT_FILLING,
  SLOT_IN_USE,
  type CompoundHetTables
} from '../../../shared/sql/compound-het-index-sql'
import { fillCompoundHetIndexFor } from '../compound-het-fill'
import { LOCK_POLL_MAX_MS, lockSummaryForWriteWithin } from './cohort-summary-lock'
import { summaryAwaitsRebuild } from './cohort-summary-state-sql'
import { quoteIdentifier } from './identifiers'
import { liftClientQueryTimeout, runOrDestroy } from './long-running-client'

interface ScopedPool {
  /** `ending`: the session was closed. */
  pool: Pick<Pool, 'connect'> & { readonly ending?: boolean }
  schema: string
}

/** What a step reads without the lock may legitimately take this long. */
const STATEMENT_TIMEOUT_MS = 30 * 60 * 1000
/** An import or a rebuild holds the lock: the step gives up its transaction after a while. */
const LOCK_WAIT_MS = 5_000
/** Index rows deleted under one hold of the lock. */
const ROWS_PER_DELETE = 100_000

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

/** `apply` stores under the lock what a step has read: the variants of `batch`. */
interface Prepared {
  apply: () => Promise<unknown>
  batch?: CompoundHetBatch<UnfilledSlot>
}
interface Job {
  client: PoolClient
  tables: CompoundHetTables
  carriers: string
  slots: string
  changes: string
}

/** Forgets the slots of the cases and families noted as changed, and their notes. */
async function forgetChanged({ client, tables, changes, slots, carriers }: Job): Promise<void> {
  const isNew = await client.query(`SELECT 1 FROM ${changes} WHERE case_id < 0 LIMIT 1`)
  if (isNew.rows.length > 0) {
    // The ids of the summary rows are new: nothing in the index is of use.
    await client.query(`DELETE FROM ${slots}`)
    const deleted = await client.query(
      `DELETE FROM ${carriers} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${carriers} LIMIT ${ROWS_PER_DELETE}))`
    )
    if (deleted.rowCount === 0) await client.query(`DELETE FROM ${changes}`)
    return
  }
  const { rows } = await client.query<{ case_id: string; group_id: string }>(
    `DELETE FROM ${changes} RETURNING case_id, group_id`
  )
  await client.query(
    forgetSlotsSql(
      tables,
      '(SELECT * FROM unnest($1::bigint[], $2::bigint[]) AS u(case_id, group_id))'
    ),
    [rows.map((row) => row.case_id), rows.map((row) => row.group_id)]
  )
}

/** Takes bits of forgotten slots off the index, then the slots themselves. */
async function removeForgotten({ client, tables, slots, carriers }: Job): Promise<void> {
  const { rows } = await client.query<{ found: string }>(
    `WITH found AS MATERIALIZED (
       SELECT b.ctid AS id, b.het & ~f.bits AS het, b.paternal & ~f.bits AS paternal,
         b.maternal & ~f.bits AS maternal
       FROM ${carriers} b JOIN (${forgottenBitsSql(tables)}) f ON f.word = b.word
       WHERE (b.het | b.paternal | b.maternal) & f.bits <> 0 LIMIT ${ROWS_PER_DELETE}
     ), emptied AS (
       DELETE FROM ${carriers} b USING found f
       WHERE b.ctid = f.id AND f.het | f.paternal | f.maternal = 0
     ), kept AS (
       UPDATE ${carriers} b SET het = f.het, paternal = f.paternal, maternal = f.maternal
       FROM found f WHERE b.ctid = f.id AND f.het | f.paternal | f.maternal <> 0
     )
     SELECT COUNT(*) AS found FROM found`
  )
  if (Number(rows[0].found) === 0) {
    await client.query(`DELETE FROM ${slots} WHERE case_id IS NULL`)
  }
}

/** Reads the next variants, small cases together. */
async function readVariants(job: Job, unfilled: UnfilledSlot[], size: StepSize): Promise<Prepared> {
  const { client, tables, carriers, slots } = job
  const batch = nextBatch(unfilled, size)
  const [first] = batch.slots
  const after = first.filled_chr === null ? [] : [first.filled_chr, first.filled_pos]
  let end: [string, string] | undefined
  if (batch.variants !== null) {
    const locus = after.length > 0 ? '$2::text, $3::bigint' : null
    const { rows } = await client.query<{ chr: string; pos: string }>(
      partEndSql(tables, '$1::bigint', locus, batch.variants),
      [first.case_id, ...after]
    )
    if (rows.length > 0) end = [rows[0].chr, rows[0].pos]
  }
  const taken = await client.query<{ slot: number }>(`SELECT slot FROM ${slots}`)
  const free = freeSlotNumbers(
    taken.rows.map((row) => row.slot),
    batch.slots.length
  )
  const targets =
    '(SELECT * FROM unnest($1::int[], $2::bigint[], $3::bigint[]) AS u(slot, case_id, group_id))'
  const values: unknown[] = [
    batch.slots.map((slot, index) => slot.slot ?? free[index]),
    batch.slots.map((slot) => slot.case_id),
    batch.slots.map((slot) => slot.group_id)
  ]
  const locus = (bound: unknown[]): string => {
    values.push(...bound)
    return `$${values.length - 1}::text, $${values.length}::bigint`
  }
  const slotValues = [
    ...values,
    end === undefined ? SLOT_FILLED : SLOT_FILLING,
    ...(end ?? [null, null])
  ]
  const part = {
    after: after.length > 0 ? locus(after) : null,
    to: end !== undefined ? locus(end) : null
  }
  await client.query(
    `CREATE TEMP TABLE compound_het_new ON COMMIT DROP AS ${compoundHetFillSql(tables, targets, part)}`,
    values
  )
  const apply = async (): Promise<void> => {
    // ON CONFLICT, not a join: after a rebuild the statistics may say that the index is
    // empty, and PostgreSQL would compare each new row with every other.
    await client.query(
      `INSERT INTO ${carriers} AS b (summary_id, gene_symbol, word, het, paternal, maternal)
       SELECT * FROM compound_het_new
       ON CONFLICT (summary_id, word, md5(gene_symbol)) DO UPDATE SET het = b.het | excluded.het,
         paternal = b.paternal | excluded.paternal, maternal = b.maternal | excluded.maternal`
    )
    await client.query(
      `INSERT INTO ${slots} (slot, case_id, group_id, stage, filled_chr, filled_pos)
       SELECT t.*, $4::int, $5::text, $6::bigint FROM ${targets} t
       ON CONFLICT (slot) DO UPDATE SET stage = excluded.stage,
         filled_chr = excluded.filled_chr, filled_pos = excluded.filled_pos`,
      slotValues
    )
  }
  // The last part of a slot may be small: how long it takes says nothing.
  return { apply, batch: batch.variants !== null && end === undefined ? undefined : batch }
}

/** Marks the twins, and takes the filled slots into use. */
async function finish({ client, tables, carriers, slots }: Job): Promise<Prepared> {
  const { rows } = await client.query<{ id: string }>(twinSummaryIdsSql(tables))
  const apply = async (): Promise<void> => {
    if (rows.length > 0) {
      await client.query(
        `UPDATE ${carriers} SET twin = 1 WHERE twin = 0 AND summary_id = ANY($1::bigint[])`,
        [rows.map((row) => row.id)]
      )
    }
    await client.query(
      `UPDATE ${slots} SET stage = ${SLOT_IN_USE} WHERE stage = ${SLOT_FILLED} AND case_id IS NOT NULL`
    )
  }
  return { apply }
}

/** What the next step reads without the lock, and then stores; null when nothing is left. */
async function prepareStep(job: Job, size: StepSize): Promise<Prepared | null> {
  const { client, tables, changes, slots } = job
  const { rows } = await client.query<{ changed: boolean; forgotten: boolean; filled: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ${changes}) AS changed,
       EXISTS (SELECT 1 FROM ${slots} WHERE case_id IS NULL) AS forgotten,
       EXISTS (SELECT 1 FROM ${slots} WHERE stage = ${SLOT_FILLED}) AS filled`
  )
  const [{ changed, forgotten, filled }] = rows
  if (changed) return { apply: () => forgetChanged(job) }
  if (forgotten) return { apply: () => removeForgotten(job) }
  const unfilled = await client.query<Record<keyof UnfilledSlot, string>>(unfilledSlotsSql(tables))
  if (unfilled.rows.length > 0) {
    const all = unfilled.rows.map((row) => ({
      ...row,
      slot: row.slot === null ? null : Number(row.slot),
      group_id: Number(row.group_id),
      variant_count: Number(row.variant_count)
    }))
    return readVariants(job, all, size)
  }
  return filled ? finish(job) : null
}

/** One step of filling the index, in one transaction (compound-het-fill-sql.ts). */
export async function fillCompoundHetIndexStep(
  { pool, schema }: ScopedPool,
  size: StepSize
): Promise<CompoundHetStep> {
  if (pool.ending === true) return { done: true }
  const tables = tablesOf(schema)
  const client = await pool.connect()
  const restoreQueryTimeout = liftClientQueryTimeout(client)
  const job: Job = {
    client,
    tables,
    carriers: tables.table(COMPOUND_HET_CARRIERS),
    slots: tables.table(COMPOUND_HET_SLOTS),
    changes: tables.table(COMPOUND_HET_CHANGES)
  }
  let failure: Error | undefined
  const end = async (result: CompoundHetStep, statement = 'ROLLBACK'): Promise<CompoundHetStep> => {
    await client.query(statement)
    return result
  }
  try {
    await client.query('BEGIN')
    await client.query(
      `SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL enable_nestloop = off`
    )
    // Another server fills this index: it does the rest too.
    const only = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext('varlens-compound-het-fill')) AS locked",
      [schema]
    )
    if (!only.rows[0].locked) return await end({ done: true })
    if (await summaryAwaitsRebuild({ schema, client })) return await end({ done: true })
    const { rows: before } = await client.query(`SELECT 1 FROM ${job.changes} LIMIT 1`)
    const step = await prepareStep(job, size)
    if (step === null) return await end({ done: true })
    if (!(await lockSummaryForWriteWithin(client, schema, LOCK_WAIT_MS))) {
      return await end({ done: false, busy: true })
    }
    const lockedAt = performance.now()
    const { rows: now } = await client.query(`SELECT 1 FROM ${job.changes} LIMIT 1`)
    // Changed since it was read: again.
    if (now.length > before.length) return await end({ done: false })
    if (await summaryAwaitsRebuild({ schema, client })) return await end({ done: true })
    await step.apply()
    await client.query('COMMIT')
    if (step.batch === undefined) return { done: false }
    return { done: false, stored: { batch: step.batch, lockedMs: performance.now() - lockedAt } }
  } catch (error) {
    failure = await runOrDestroy(client, 'ROLLBACK')
    throw error
  } finally {
    restoreQueryTimeout()
    client.release(failure)
  }
}

/** Starts the job if a case or a family is missing, also before a cohort search (../compound-het-fill.ts). */
export async function prepareCompoundHetIndex(
  scope: ScopedPool & { pool: Pick<Pool, 'query'> },
  search: { inheritance_modes?: readonly string[] } = {}
): Promise<void> {
  const tables = tablesOf(scope.schema)
  const { rows } = await scope.pool.query<{ gap: boolean }>(
    compoundHetGapSql(tables, COMPOUND_HET_MODES)
  )
  if (rows[0]?.gap !== true) return
  const left = await scope.pool.query<{ left_rows: string }>(rowsLeftSql(tables))
  const rowsLeft = Number(left.rows[0]?.left_rows ?? 0)
  await fillCompoundHetIndexFor(search, scope.schema, rowsLeft, async (stop) => {
    const isFilled = await runCompoundHetSteps(
      (size) => fillCompoundHetIndexStep(scope, size),
      LOCK_POLL_MAX_MS + 50,
      stop
    )
    if (isFilled) await scope.pool.query(`ANALYZE ${tables.table(COMPOUND_HET_CARRIERS)}`)
  })
}
