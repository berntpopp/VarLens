import { Pool, type ClientBase } from 'pg'

import { buildPostgresPoolConfig, type PostgresStorageConfig } from '../config'

/**
 * pg-pool hands a new client out only after this has settled, so it always
 * comes before the client's first query.
 *
 * Pooled queries read one page or one aggregate: compiling them costs hundreds
 * of milliseconds and saves none. A `SET` and not a startup parameter, because
 * PgBouncer refuses a connection that sends `options`. It only affects speed,
 * so a server that rejects it is used as it is; a lost connection rejects the
 * caller's own query. Under transaction pooling the setting stays with
 * whichever server connection ran it, which is harmless for the same reason.
 */
async function prepareClient(client: ClientBase): Promise<void> {
  client.on('error', () => undefined)
  await client.query('SET jit = off').catch(() => undefined)
}

/**
 * The only way VarLens opens a pool. pg-pool listens for a client's `error`
 * event while the client is idle, but not while it is checked out: without a
 * listener of its own, a connection lost during a transaction or an export (a
 * server restart, a failover) is an uncaught exception that ends the process.
 * The loss is not swallowed: the running query rejects, and so does the next
 * one on that client.
 */
export function createPostgresPool(config: PostgresStorageConfig): Pool {
  const pool = new Pool({ ...buildPostgresPoolConfig(config), onConnect: prepareClient })
  // Idle clients, before a storage session adds its logging listener.
  pool.on('error', () => undefined)
  return pool
}
