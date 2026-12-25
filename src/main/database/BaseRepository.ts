import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { sql, type Kysely, type CompiledQuery, type RawBuilder } from 'kysely'
import type { VarlensDatabase } from '../../shared/types/database-schema'
import { InvalidParametersError } from '../ipc/errors'
import { DatabaseError, TransactionError } from './errors'

/**
 * For `updated_at`: now, but later than the stored one in any case. So two changes
 * within one millisecond differ, and the stamp says whether a record was changed.
 */
export const laterStamp = (): RawBuilder<number> => sql<number>`max(${Date.now()}, updated_at + 1)`

/**
 * Base class for all database repositories.
 *
 * All repositories use the Kysely compile+execute pattern: Kysely builds SQL
 * with full type safety, then `compile()` produces a `CompiledQuery` that is
 * executed synchronously via better-sqlite3's `prepare().all/get/run`.
 */
export class BaseRepository {
  constructor(
    protected db: DatabaseType,
    protected kysely: Kysely<VarlensDatabase>
  ) {}

  /**
   * Compile a Kysely query and execute synchronously via better-sqlite3.
   * Returns all matching rows.
   */
  protected execAll<T>(query: { compile: () => CompiledQuery<T> }): T[] {
    const compiled = query.compile()
    return this.db.prepare(compiled.sql).all(...compiled.parameters) as T[]
  }

  /**
   * Compile a Kysely query and execute synchronously, returning the first row or undefined.
   */
  protected execFirst<T>(query: { compile: () => CompiledQuery<T> }): T | undefined {
    const compiled = query.compile()
    return this.db.prepare(compiled.sql).get(...compiled.parameters) as T | undefined
  }

  /**
   * Compile a Kysely INSERT/UPDATE/DELETE and execute synchronously.
   * Returns the better-sqlite3 RunResult (lastInsertRowid, changes).
   */
  protected execRun(query: { compile: () => CompiledQuery }): {
    lastInsertRowid: number | bigint
    changes: number
  } {
    const compiled = query.compile()
    return this.db.prepare(compiled.sql).run(...compiled.parameters)
  }

  /**
   * Run `fn` in one write transaction (a savepoint inside an open one).
   *
   * IMMEDIATE, because SQLite never waits for the lock when a transaction that
   * has already read turns into a write: with a deferred BEGIN, every
   * read-then-write failed at once with "database is locked" while an import
   * was writing, whatever the `busy_timeout`. Typed errors thrown by `fn` keep
   * their class; anything else becomes a {@link TransactionError}.
   */
  protected runTransaction<T>(fn: () => T): T {
    try {
      return this.db.transaction(fn).immediate()
    } catch (error) {
      if (error instanceof DatabaseError || error instanceof InvalidParametersError) throw error
      throw new TransactionError('Transaction failed', error instanceof Error ? error : undefined)
    }
  }
}
