import type { DatabaseService } from '../../database/DatabaseService'
import { readDb, writeDb } from '../../database/read-db'
import type { CacheSizeInfo } from '../../../shared/types/api-enrichment'
import { mainLogger } from '../MainLogger'
import { ApiCache, type ApiCachePrefix, type CachedResponse, type ResponseCache } from './ApiCache'

const warn = (action: string, error: unknown): void =>
  mainLogger.warn(
    `API cache ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
    'api'
  )

/**
 * The API cache in the open database, whichever that is, read and written outside the
 * main thread. Without a SQLite database (PostgreSQL workspace) it is kept in memory.
 */
export class SessionApiCache implements ResponseCache {
  private readonly memory = new ApiCache(() => {
    throw new Error('No SQLite database is open')
  })

  constructor(private readonly getDb: () => DatabaseService) {}

  private openDb(): DatabaseService | null {
    try {
      return this.getDb()
    } catch {
      return null
    }
  }

  async get(key: string): Promise<CachedResponse | null> {
    const db = this.openDb()
    if (db === null) return this.memory.get(key)
    try {
      return await readDb(db, 'api-cache:get', key)
    } catch (error) {
      warn('read', error)
      return null
    }
  }

  set(key: string, data: string, ttlDays?: number): void {
    const db = this.openDb()
    if (db === null) this.memory.set(key, data, ttlDays)
    else writeDb(db, 'api-cache:set', key, data, ttlDays).catch((error) => warn('write', error))
  }

  async clearByPrefix(prefix: ApiCachePrefix): Promise<number> {
    const db = this.openDb()
    return db === null ? this.memory.clearByPrefix(prefix) : writeDb(db, 'api-cache:clear', prefix)
  }

  async getCacheStats(): Promise<CacheSizeInfo> {
    const db = this.openDb()
    return db === null ? this.memory.getCacheStats() : readDb(db, 'api-cache:stats')
  }
}
