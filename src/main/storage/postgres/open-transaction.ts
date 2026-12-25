import type { Pool, PoolClient } from 'pg'

/**
 * Stands in for the pool, so that a repository's write takes part in a
 * transaction that is already open: `withTransaction` neither begins nor ends
 * one on it, and a second connection cannot be taken by mistake.
 */
export class OpenTransaction {
  readonly query: Pool['query']

  constructor(readonly client: PoolClient) {
    this.query = client.query.bind(client) as Pool['query']
  }

  connect(): never {
    throw new Error('This write is part of an open transaction')
  }
}
