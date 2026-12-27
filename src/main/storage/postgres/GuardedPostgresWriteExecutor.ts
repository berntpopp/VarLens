import type { Pool, PoolClient } from 'pg'

import type { ExpectedValues } from '../../../shared/types/expected-values'
import { DatabaseError } from '../../database/errors'
import { InvalidParametersError } from '../../ipc/errors'
import {
  mayWrite,
  storedRecordOf,
  type FoundRecord,
  type RecordKey,
  type StoredRecord
} from '../stored-record'
import type { StorageWriteExecutor, StorageWriteTask } from '../write-executor'
import { quoteIdentifier } from './identifiers'
import { OpenTransaction } from './open-transaction'
import type { Row } from './row-values'
import { withTransaction } from './transaction'

/** Another session would have to delete and add the record this often in between. */
const MAX_ATTEMPTS = 5

/** They compare in their own transaction, which takes the summary lock before any row. */
const comparesItself = (type: string): boolean =>
  type.startsWith('annotations:') || type.startsWith('transcripts:')

/**
 * Runs a write that carries expected values: locks the record, compares, and
 * writes in the same transaction. Whoever changes the record at the same time
 * is either seen by the comparison or waits until the write is done.
 */
export class GuardedPostgresWriteExecutor implements StorageWriteExecutor {
  private readonly unguarded: StorageWriteExecutor

  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly createExecutor: (pool: Pool) => StorageWriteExecutor
  ) {
    this.unguarded = createExecutor(pool)
  }

  async execute(task: StorageWriteTask): Promise<unknown> {
    const { expected } = task
    if (expected === undefined || comparesItself(task.type)) {
      return await this.unguarded.execute(task)
    }
    const record = storedRecordOf(task)
    if (record === undefined) {
      throw new InvalidParametersError(`${task.type} does not compare stored values`)
    }
    return await withTransaction(this.pool, (client) =>
      this.compareAndWrite(client, task, record, expected)
    )
  }

  private async compareAndWrite(
    client: PoolClient,
    task: StorageWriteTask,
    record: StoredRecord,
    expected: ExpectedValues
  ): Promise<unknown> {
    if (!mayWrite(record, expected, await this.lockAndFind(client, record))) return undefined
    const pool = new OpenTransaction(client) as unknown as Pool
    return await this.createExecutor(pool).execute(task)
  }

  private async lockAndFind(
    client: PoolClient,
    { row, list, placeholder, whenMissing }: StoredRecord
  ): Promise<FoundRecord> {
    const found =
      row === undefined
        ? undefined
        : await this.lockRow(client, row, whenMissing === 'create' ? placeholder : undefined)
    if (list === undefined) return { row: found, listRows: [] }
    // Every writer of a list locks its parent first. The links of a case have no parent
    // of their own: this lock is for two saves of the whole list, single links are merged.
    if (row === undefined) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
        this.schema,
        `${list.table}:${Object.values(list.key).join(':')}`
      ])
    }
    const { rows } = await this.select(client, list, row === undefined)
    return { row: found, listRows: rows }
  }

  /** The locked row; undefined when there was none, with the placeholder now in its place. */
  private async lockRow(
    client: PoolClient,
    at: { table: string; key: RecordKey },
    placeholder: Row | undefined
  ): Promise<Row | undefined> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { rows } = await this.select(client, at, true)
      if (rows.length > 0 || placeholder === undefined) return rows[0]
      // Waits for a session that is adding the same record; it is read again then.
      const values = { ...at.key, ...placeholder }
      const columns = Object.keys(values).map(quoteIdentifier)
      const parameters = columns.map((_, index) => `$${index + 1}`)
      const inserted = await client.query(
        `INSERT INTO ${this.table(at.table)} (${columns.join(', ')})
         VALUES (${parameters.join(', ')})
         ON CONFLICT DO NOTHING`,
        Object.values(values)
      )
      if (inserted.rowCount === 1) return undefined
    }
    throw new DatabaseError(`The record in ${at.table} keeps changing`)
  }

  private select(
    client: PoolClient,
    { table, key }: { table: string; key: RecordKey },
    isLocked: boolean
  ): Promise<{ rows: Row[] }> {
    const conditions = Object.keys(key).map(
      (name, index) => `${quoteIdentifier(name)} = $${index + 1}`
    )
    return client.query<Row>(
      `SELECT * FROM ${this.table(table)}
        WHERE ${conditions.join(' AND ')} ${isLocked ? 'FOR UPDATE' : ''}`,
      Object.values(key)
    )
  }

  private table(name: string): string {
    return `${quoteIdentifier(this.schema)}.${quoteIdentifier(name)}`
  }
}
