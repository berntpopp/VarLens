import type { PoolClient } from 'pg'

import { OpenTransaction } from './open-transaction'

export interface TransactionCapablePool {
  connect: () => Promise<PoolClient>
}

/**
 * Runs an async operation inside a transaction on a dedicated PoolClient.
 *
 * Automatically manages:
 * - Connecting a client from the pool
 * - BEGIN before operation
 * - COMMIT on success
 * - ROLLBACK on error (catching rollback errors to preserve the original exception)
 * - Releasing the client back to the pool, passing any rollback failure to release(err)
 *   so the pool discards broken connections.
 *
 * On an `OpenTransaction` the operation takes part in that one instead.
 */
export async function withTransaction<T>(
  pool: TransactionCapablePool,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (pool instanceof OpenTransaction) return await operation(pool.client)
  const client = await pool.connect()
  let rollbackError: unknown = undefined
  try {
    await client.query('BEGIN')
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch (rbErr) {
      rollbackError = rbErr
    }
    throw error
  } finally {
    client.release(rollbackError as Error | boolean | undefined)
  }
}

/** Runs `operation` on one client that sees one state of the database throughout. Read only. */
export async function inReadSnapshot<T>(
  pool: TransactionCapablePool,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> {
  return withTransaction(pool, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    return operation(client)
  })
}
