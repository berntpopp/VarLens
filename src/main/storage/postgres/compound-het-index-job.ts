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
  gapSizeSql,
  nextBatch,
  partEndSql,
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
  pool: Pick<Pool, 'connect' | 'query'> & { readonly ending?: boolean }
  schema: string
}

/** What a step reads without the lock may legitimately take this long. */
const STATEMENT_TIMEOUT_MS = 30 * 60 * 1000
const CANCEL_INTERVAL_MS = 50
/** An import or a rebuild holds the lock: the step gives up its transaction after a while. */
const LOCK_WAIT_MS = 5_000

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
async function forgetChanged(
  { client, tables, changes, slots, carriers }: Job,
  rowsPerStep: number
): Promise<void> {
  const isNew = await client.query(`SELECT 1 FROM ${changes} WHERE case_id < 0 LIMIT 1`)
  if (isNew.rows.length > 0) {
    // The ids of the summary rows are new: nothing in the index is of use.
    await client.query(`DELETE FROM ${slots}`)
    const deleted = await client.query(
      `DELETE FROM ${carriers} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${carriers} LIMIT ${rowsPerStep}))`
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

/**
 * Takes the bits of forgotten slots off the next rows of the index; after the last one, the
 * slots themselves. `filled_pos` of such a slot is the summary row that it has reached.
 */
async function removeForgotten(
  { client, tables, slots, carriers }: Job,
  rowsPerStep: number
): Promise<void> {
  // Whatever the statistics say: a scan of the whole index would keep the lock for seconds.
  await client.query('SET LOCAL enable_seqscan = off')
  const { rows } = await client.query<{ after: string; to: string | null }>(
    `SELECT p.after, (
       SELECT b.summary_id FROM ${carriers} b WHERE b.summary_id > p.after
       ORDER BY b.summary_id LIMIT 1 OFFSET ${rowsPerStep - 1}
     ) AS to
     FROM (SELECT MIN(COALESCE(filled_pos, 0)) AS after FROM ${slots} WHERE case_id IS NULL) p`
  )
  const [{ after, to }] = rows
  await client.query(
    `WITH found AS MATERIALIZED (
       SELECT b.ctid AS id, b.het & ~f.bits AS het, b.paternal & ~f.bits AS paternal,
         b.maternal & ~f.bits AS maternal
       FROM ${carriers} b JOIN (${forgottenBitsSql(tables)}) f ON f.word = b.word
       WHERE b.summary_id > $1::bigint ${to === null ? '' : 'AND b.summary_id <= $2::bigint'}
         AND (b.het | b.paternal | b.maternal) & f.bits <> 0
     ), emptied AS (
       DELETE FROM ${carriers} b USING found f
       WHERE b.ctid = f.id AND f.het | f.paternal | f.maternal = 0
     )
     UPDATE ${carriers} b SET het = f.het, paternal = f.paternal, maternal = f.maternal
     FROM found f WHERE b.ctid = f.id AND f.het | f.paternal | f.maternal <> 0`,
    to === null ? [after] : [after, to]
  )
  await client.query(
    to === null
      ? `DELETE FROM ${slots} WHERE case_id IS NULL`
      : `UPDATE ${slots} SET filled_pos = ${to} WHERE case_id IS NULL`
  )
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
      partEndSql(
        `${tables.table('variants_all')} v WHERE v.case_id = $1::bigint`,
        locus,
        batch.variants
      ),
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
async function finish(
  { client, tables, carriers, slots }: Job,
  rowsPerStep: number
): Promise<Prepared> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT t.id FROM (${twinSummaryIdsSql(tables)}) t
     WHERE EXISTS (SELECT 1 FROM ${carriers} b WHERE b.summary_id = t.id AND b.twin = 0)
     LIMIT ${rowsPerStep + 1}`
  )
  const apply = async (): Promise<void> => {
    if (rows.length > 0) {
      await client.query(
        `UPDATE ${carriers} SET twin = 1 WHERE twin = 0 AND summary_id = ANY($1::bigint[])`,
        [rows.map((row) => row.id)]
      )
    }
    if (rows.length > rowsPerStep) return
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
  if (changed) return { apply: () => forgetChanged(job, size.rows) }
  if (forgotten) return { apply: () => removeForgotten(job, size.rows) }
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
  return filled ? finish(job, size.rows) : null
}

/** One step of filling the index, in one transaction (compound-het-fill-sql.ts). */
export async function fillCompoundHetIndexStep(
  { pool, schema }: ScopedPool,
  size: StepSize,
  stop?: AbortSignal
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
  const { processID } = client as { processID?: number }
  let cancelling: NodeJS.Timeout | undefined
  const cancel = (): void => {
    // The statement may take seconds, and whoever closes the database waits for it. Again
    // until the step is over: between two statements there is nothing to cancel.
    failure = new Error('stopped')
    pool.query('SELECT pg_cancel_backend($1)', [processID]).catch(() => undefined)
    cancelling = setTimeout(cancel, CANCEL_INTERVAL_MS)
  }
  stop?.addEventListener('abort', cancel, { once: true })
  if (stop?.aborted === true) cancel()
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
    if (!(await lockSummaryForWriteWithin(client, schema, LOCK_WAIT_MS, stop))) {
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
    failure = (await runOrDestroy(client, 'ROLLBACK')) ?? failure
    throw error
  } finally {
    stop?.removeEventListener('abort', cancel)
    clearTimeout(cancelling)
    restoreQueryTimeout()
    // Not used again after `stop`, which may reach it late.
    client.release(failure)
  }
}

/** Starts the job if a case or a family is missing, also before a cohort search (../compound-het-fill.ts). */
export async function prepareCompoundHetIndex(
  scope: ScopedPool,
  search: { inheritance_modes?: readonly string[] } = {}
): Promise<void> {
  const tables = tablesOf(scope.schema)
  const { rows } = await scope.pool.query<{ gap: boolean }>(
    compoundHetGapSql(tables, COMPOUND_HET_MODES)
  )
  if (rows[0]?.gap !== true) return
  const { rows: sizes } = await scope.pool.query<{ rows_left: string; rows_in_all: string }>(
    gapSizeSql(tables)
  )
  const [rowsLeft, rowsInAll] = [Number(sizes[0].rows_left), Number(sizes[0].rows_in_all)]
  await fillCompoundHetIndexFor(search, scope.schema, { rowsLeft, rowsInAll }, async (stop) => {
    const isFilled = await runCompoundHetSteps(
      (size) => fillCompoundHetIndexStep(scope, size, stop),
      LOCK_POLL_MAX_MS + 50,
      stop
    )
    if (isFilled) await scope.pool.query(`ANALYZE ${tables.table(COMPOUND_HET_CARRIERS)}`)
  })
}
