/**
 * A database connection lost while a client is checked out (server restart,
 * failover, pg_terminate_backend) must reach the caller as a rejection, give
 * the pool slot back and never end the process: pg-pool drops its own `error`
 * listener on checkout, and an `error` event without a listener throws.
 *
 * Gated by VARLENS_RUN_POSTGRES_E2E=1.
 */
import { Client, type Pool } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPostgresStorageConfig } from '../../../src/main/storage/config'
import { streamLongQuery } from '../../../src/main/storage/postgres/long-running-client'
import { createPostgresPool } from '../../../src/main/storage/postgres/postgres-pool'
import { withTransaction } from '../../../src/main/storage/postgres/transaction'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

describe.skipIf(!RUN)('a pooled session', () => {
  const pools: Pool[] = []
  const open = (): Pool => {
    const pool = createPostgresPool(getPostgresStorageConfig({ VARLENS_PG_URL: PG_URL })!)
    pools.push(pool)
    return pool
  }

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await Promise.all(pools.splice(0).map((pool) => pool.end()))
  })

  it('has JIT off before its first query and keeps the PGOPTIONS of the user', async () => {
    vi.stubEnv('PGOPTIONS', '-c work_mem=7MB')
    const { rows } = await open().query(
      `SELECT current_setting('jit') AS jit, current_setting('work_mem') AS work_mem`
    )
    expect(rows).toEqual([{ jit: 'off', work_mem: '7MB' }])
  })

  it('is used as it is when the server rejects the setting', async () => {
    const query = vi.spyOn(Client.prototype, 'query')
    query.mockImplementationOnce((() => Promise.reject(new Error('unrecognized'))) as never)
    await expect(open().query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] })
    expect(query.mock.calls[0]).toEqual(['SET jit = off'])
  })
})

describe.skipIf(!RUN)('a lost connection rejects the caller and frees the slot', () => {
  const applicationName = `varlens-loss-${process.pid}`
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown): void => void uncaught.push(error)
  let savedListeners: NodeJS.UncaughtExceptionListener[]
  let admin: Client
  let pool: Pool

  beforeEach(async () => {
    // Record instead of letting vitest (or the process) handle it.
    savedListeners = process.listeners('uncaughtException')
    process.removeAllListeners('uncaughtException')
    process.on('uncaughtException', onUncaught)
    uncaught.length = 0
    admin = new Client({ connectionString: PG_URL })
    await admin.connect()
    pool = createPostgresPool(
      getPostgresStorageConfig({
        VARLENS_PG_URL: PG_URL,
        VARLENS_PG_APPLICATION_NAME: applicationName,
        VARLENS_PG_POOL_MAX: '1'
      })!
    )
  }, 60_000)

  afterEach(async () => {
    await pool.end()
    await admin.end()
    process.removeAllListeners('uncaughtException')
    for (const listener of savedListeners) process.on('uncaughtException', listener)
  }, 60_000)

  /** Resolves once the server has closed the pool's connection. */
  async function terminatePoolConnections(): Promise<void> {
    const killed = await admin.query(
      `SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE application_name = $1`,
      [applicationName]
    )
    expect(killed.rowCount).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  /** max: 1, so this answers only when the lost client's slot is free again. */
  async function expectPoolUsable(): Promise<void> {
    await expect(pool.query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] })
    expect(uncaught).toEqual([])
  }

  it('during a statement inside a transaction', async () => {
    const work = withTransaction(pool, (client) => client.query('SELECT pg_sleep(30)'))
    const outcome = expect(work).rejects.toThrow(/terminat/i)
    await new Promise((resolve) => setTimeout(resolve, 100))
    await terminatePoolConnections()
    await outcome
    await expectPoolUsable()
  }, 60_000)

  it('between two statements of a transaction', async () => {
    await expect(
      withTransaction(pool, async (client) => {
        await client.query('SELECT 1')
        await terminatePoolConnections()
        await client.query('SELECT 1')
      })
    ).rejects.toThrow()
    await expectPoolUsable()
  }, 60_000)

  it('while an export waits for its next batch', async () => {
    // More rows than the client buffers, then a row that never arrives.
    const rows = streamLongQuery(
      pool,
      'SELECT g, CASE WHEN g > 300 THEN pg_sleep(30) END FROM generate_series(1, 400) g',
      []
    )
    const consume = (async () => {
      const seen: unknown[] = []
      for await (const row of rows) seen.push(row)
      return seen
    })()
    const outcome = expect(consume).rejects.toThrow('lost its database connection')
    await new Promise((resolve) => setTimeout(resolve, 300))
    await terminatePoolConnections()
    await outcome
    await expectPoolUsable()
  }, 60_000)

  it('while the consumer of an export is busy with a row', async () => {
    const rows = streamLongQuery(pool, 'SELECT g FROM generate_series(1, 100000) g', [])
    expect((await rows.next()).done).toBe(false)
    await terminatePoolConnections()
    // The slot is free although nobody pulled another row.
    await expectPoolUsable()
    await expect(rows.next()).rejects.toThrow('lost its database connection')
  }, 60_000)

  it('when the consumer of an export stops after the loss', async () => {
    const rows = streamLongQuery(pool, 'SELECT g FROM generate_series(1, 100000) g', [])
    expect((await rows.next()).done).toBe(false)
    await terminatePoolConnections()
    await rows.return(undefined)
    await expectPoolUsable()
  }, 60_000)
})
