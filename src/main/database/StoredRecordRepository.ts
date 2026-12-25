import { BaseRepository } from './BaseRepository'
import type { FoundRecord, StoredRecord } from '../storage/stored-record'

/** Reads a record that is about to be written, whatever its table. */
export class StoredRecordRepository extends BaseRepository {
  runInTransaction<T>(fn: () => T): T {
    return this.runTransaction(fn)
  }

  find({ row, list }: StoredRecord): FoundRecord {
    return {
      row: row === undefined ? undefined : this.rows(row.table, row.key)[0],
      listRows: list === undefined ? [] : this.rows(list.table, list.key)
    }
  }

  /** Names come from `stored-record.ts` only. */
  private rows(table: string, key: Record<string, string | number>): Record<string, unknown>[] {
    const where = Object.keys(key).map((column) => `"${column}" = ?`)
    return this.db
      .prepare(`SELECT * FROM "${table}" WHERE ${where.join(' AND ')}`)
      .all(...Object.values(key)) as Record<string, unknown>[]
  }
}
