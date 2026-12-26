// @vitest-environment node
/**
 * The web burden run reads its genes in batches from one snapshot on one connection, and gives
 * that connection back however the run ends. The desktop side of the same rules:
 * tests/main/statistics/association-streaming.test.ts.
 *
 * Gated by VARLENS_RUN_POSTGRES_E2E=1 against a real PostgreSQL.
 */
import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { runAssociationInProcess } from '../../../src/main/ipc/handlers/association-logic'
import type { AssociationBatch, AssociationConfig } from '../../../src/main/statistics/types'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { createPostgresPool } from '../../../src/main/storage/postgres/postgres-pool'
import { getPostgresStorageConfig } from '../../../src/main/storage/config'
import { PostgresAssociationDataBuilder } from '../statistics/support/association-build'
import {
  callsOf,
  CASES,
  CONFIG,
  GENES,
  VARIANTS,
  variantRow
} from '../statistics/support/streaming-fixture'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const { groupA_ids, groupB_ids } = CONFIG

describe.skipIf(!RUN)('a burden run in batches (PostgreSQL)', () => {
  const schema = `burden_${randomBytes(4).toString('hex')}`
  let admin: Pool
  let pool: Pool
  let builder: PostgresAssociationDataBuilder

  const insert = (rows: unknown[][]) =>
    admin.query(
      `INSERT INTO "${schema}".variants (case_id, chr, pos, ref, alt, gene_symbol, gt_num)
       SELECT * FROM jsonb_to_recordset($1::jsonb)
         AS r(a bigint, b text, c bigint, d text, e text, f text, g text)`,
      [JSON.stringify(rows.map(([a, b, c, d, e, f, g]) => ({ a, b, c, d, e, f, g })))]
    )

  beforeAll(async () => {
    const config = getPostgresStorageConfig({
      VARLENS_PG_URL: PG_URL,
      VARLENS_PG_SCHEMA: schema,
      VARLENS_PG_SSL_MODE: 'disable'
    })!
    admin = createPostgresPool(config)
    // One connection: a run that keeps it would block the next one.
    pool = createPostgresPool({ ...config, poolMax: 1 })
    builder = new PostgresAssociationDataBuilder(pool, schema)
    await admin.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(admin, schema, POSTGRES_MIGRATIONS).migrate()
    for (const id of CASES) {
      await admin.query(
        `INSERT INTO "${schema}".cases (id, name, file_path, file_size, variant_count, created_at)
         OVERRIDING SYSTEM VALUE VALUES ($1, $2, '/x', 0, 0, 0)`,
        [id, `case${id}`]
      )
    }
    await insert(VARIANTS)
  }, 60_000)

  afterAll(async () => {
    await pool.end()
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await admin.end()
  })

  const read = (config: AssociationConfig) =>
    builder.batches(config.groupA_ids, config.groupB_ids, config.filters, config.covariates)

  /** Every run ends with its connection in the pool, outside a transaction, with its own timeouts. */
  afterEach(async () => {
    expect([pool.totalCount - pool.idleCount, pool.waitingCount]).toEqual([0, 0])
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM pg_cursors WHERE name = 'association_rows') AS cursors,
              current_setting('transaction_isolation') AS isolation,
              current_setting('statement_timeout') AS timeout`
    )
    expect(rows).toEqual([{ cursors: 0, isolation: 'read committed', timeout: '30s' }])
  })

  it('tests every gene once, and gives the connection back before the tests', async () => {
    const idleAtProgress: number[] = []
    const { results } = await runAssociationInProcess(CONFIG, read, {
      sliceMs: 0,
      progressIntervalMs: 0,
      onProgress: () => idleAtProgress.push(pool.idleCount)
    })
    expect(new Set(results.map((r) => r.gene_symbol)).size).toBe(GENES)
    expect(idleAtProgress).toEqual(Array(GENES).fill(1))
  })

  it('all batches come from one snapshot', async () => {
    const expected = await builder.build(groupA_ids, groupB_ids, {}, ['age'])
    // An import commits when the run has read its cases and covariates, but not its genes.
    const connect = async () => {
      const client = await pool.connect()
      const query = async (sql: string, params?: unknown[]) => {
        if (sql.startsWith('DECLARE')) {
          await insert([variantRow(1, 9000, 'LATE')])
          await admin.query(
            `DELETE FROM "${schema}".variants_all WHERE gene_symbol = 'G99' AND case_id = 1`
          )
        }
        return client.query(sql, params)
      }
      return { query, release: (error?: Error) => client.release(error) }
    }
    const observed = new PostgresAssociationDataBuilder({ connect } as never, schema)
    const seen: AssociationBatch[] = []
    try {
      for await (const batch of observed.batches(groupA_ids, groupB_ids, {}, ['age'])) {
        seen.push(batch)
      }
      expect(seen.length).toBeGreaterThan(2)
      expect(seen.flatMap((batch) => batch.genes.map((gene) => gene.gene_symbol))).toEqual(
        expected.genes.map((gene) => gene.gene_symbol)
      )
      expect(seen.at(-1)!.genes.at(-1)).toMatchObject({
        gene_symbol: 'G99',
        groupA_carrier_count: 2
      })
    } finally {
      await admin.query(`DELETE FROM "${schema}".variants_all WHERE gene_symbol = 'LATE'`)
      await insert(callsOf(1, 99))
    }
  })

  it('cancel while the genes are read ends the run and the transaction', async () => {
    const controller = new AbortController()
    async function* cancelledAfterFirst(config: AssociationConfig) {
      for await (const batch of read(config)) {
        controller.abort()
        yield batch
      }
    }
    const { results, warnings } = await runAssociationInProcess(CONFIG, cancelledAfterFirst, {
      signal: controller.signal
    })
    expect([results, warnings]).toEqual([[], ['Analysis cancelled']])
  })

  it('a failed statement and a lost connection reject the run, and the pool goes on', async () => {
    const badFilter: AssociationConfig = {
      ...CONFIG,
      filters: { column_filters: { pos: { operator: '=', value: 'x' } } }
    }
    await expect(runAssociationInProcess(badFilter, read)).rejects.toThrow()

    async function* cutAfterFirst(config: AssociationConfig) {
      for await (const batch of read(config)) {
        yield batch
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE query LIKE 'FETCH%association_rows%' AND datname = current_database()`
        )
      }
    }
    await expect(runAssociationInProcess(CONFIG, cutAfterFirst)).rejects.toThrow()
  })
})
