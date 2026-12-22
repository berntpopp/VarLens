import { Pool } from 'pg'

import { buildPostgresPoolConfig, type PostgresStorageConfig } from '../config'

/**
 * The only way VarLens opens a pool. pg-pool listens for a client's `error`
 * event while the client is idle, but not while it is checked out: without a
 * listener of its own, a connection lost during a transaction or an export (a
 * server restart, a failover) is an uncaught exception that ends the process.
 * The loss is not swallowed: the running query rejects, and so does the next
 * one on that client.
 */
export function createPostgresPool(config: PostgresStorageConfig): Pool {
  const pool = new Pool(buildPostgresPoolConfig(config))
  pool.on('connect', (client) => {
    client.on('error', () => undefined)
  })
  // Idle clients, before a storage session adds its logging listener.
  pool.on('error', () => undefined)
  return pool
}
