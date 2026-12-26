/**
 * API response cache service with SQLite backend
 *
 * Provides persistent caching for VEP and HPO API responses with TTL expiration.
 * Uses prepared statements for performance and implements TTL jitter to prevent
 * thundering herd on cache expiration.
 */

import type Database from 'better-sqlite3-multiple-ciphers'
import type { CacheSizeInfo } from '../../../shared/types/api-enrichment'
import { DATABASE_CONFIG } from '../../../shared/config'
import { mainLogger } from '../MainLogger'

export interface CachedResponse {
  data: string
  createdAt: number
}

export type ApiCachePrefix =
  | 'vep:'
  | 'hpo:'
  | 'myvariant:'
  | 'spliceai:'
  | 'uniprot:'
  | 'alphafold:'
  | 'interpro:'
  | 'gnomad:'
  | 'clinvar:'
  | 'ensembl:'

/** What the API clients need of a cache: this one, or SessionApiCache in the app. */
export interface ResponseCache {
  get(key: string): CachedResponse | null | Promise<CachedResponse | null>
  /** Never fails: the caller holds a good response. */
  set(key: string, data: string, ttlDays?: number): void
  clearByPrefix(prefix: ApiCachePrefix): number | Promise<number>
}

interface CacheEntry {
  response_data: string
  created_at: number
}

interface CacheStatements {
  get: Database.Statement
  set: Database.Statement
  deleteByPrefix: Database.Statement
  cleanupExpired: Database.Statement
  prune: Database.Statement
  getCacheStats: Database.Statement
}

// Prepare statements once per connection - avoid reparsing SQL on each call
function prepareStatements(db: Database.Database): CacheStatements {
  return {
    get: db.prepare(`
      SELECT response_data, created_at
      FROM api_cache
      WHERE cache_key = ? AND expires_at > ?
    `),
    set: db.prepare(`
      INSERT INTO api_cache (cache_key, response_data, created_at, expires_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        response_data = excluded.response_data,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `),
    deleteByPrefix: db.prepare(`
      DELETE FROM api_cache WHERE cache_key LIKE ?
    `),
    cleanupExpired: db.prepare(`
      DELETE FROM api_cache WHERE expires_at <= ?
    `),
    // Keeps the newest entries within both the entry and the byte limit.
    prune: db.prepare(`
      DELETE FROM api_cache WHERE cache_key IN (
        SELECT cache_key FROM (
          SELECT
            cache_key,
            ROW_NUMBER() OVER newest AS position,
            SUM(OCTET_LENGTH(response_data)) OVER newest AS total_bytes
          FROM api_cache
          WINDOW newest AS (
            ORDER BY created_at DESC, rowid DESC ROWS UNBOUNDED PRECEDING
          )
        )
        WHERE position > ? OR total_bytes > ?
      )
    `),
    getCacheStats: db.prepare(`
      SELECT
        SUM(CASE WHEN cache_key LIKE 'vep:%' THEN 1 ELSE 0 END) as vep_count,
        SUM(CASE WHEN cache_key LIKE 'hpo:%' THEN 1 ELSE 0 END) as hpo_count,
        SUM(LENGTH(response_data)) as total_bytes
      FROM api_cache
    `)
  }
}

const MAX_SQLITE_CACHE_ENTRIES = 5_000
const MAX_MEMORY_CACHE_ENTRIES = 500
const MAX_CACHE_PAYLOAD_BYTES = 10 * 1024 * 1024
// The SQLite cache is stored inside the user's database file.
const MAX_SQLITE_CACHE_BYTES = 256 * 1024 * 1024
const MAX_MEMORY_CACHE_BYTES = 64 * 1024 * 1024
const WRITES_BETWEEN_PRUNES = 50

export interface ApiCacheLimits {
  sqliteBytes?: number
  memoryBytes?: number
}

interface MemoryCacheEntry {
  data: string
  createdAt: number
  expiresAt: number
}

export class ApiCache implements ResponseCache {
  private readonly statements = new WeakMap<Database.Database, CacheStatements>()
  // Bounded in-memory fallback when no SQLite DB is active (e.g. desktop PostgreSQL workspace).
  private readonly memoryFallback = new Map<string, MemoryCacheEntry>()
  private memoryBytes = 0
  // The first write prunes, so short sessions keep the bound too.
  private writesUntilPrune = 1

  /**
   * @param source - A connection, or a getter for the current one. Long-lived
   *   owners (IPC handlers) pass the getter so the cache follows a database
   *   switch instead of holding statements of a closed connection.
   */
  constructor(
    private readonly source: Database.Database | (() => Database.Database),
    private readonly limits: ApiCacheLimits = {}
  ) {}

  private tryGetDb(): Database.Database | null {
    if (typeof this.source !== 'function') return this.source
    try {
      const db = this.source()
      return db ?? null
    } catch {
      return null
    }
  }

  private getStmts(db: Database.Database): CacheStatements {
    let stmts = this.statements.get(db)
    if (!stmts) {
      stmts = prepareStatements(db)
      this.statements.set(db, stmts)
    }
    return stmts
  }

  /**
   * Get cached response by key
   * Returns null if key doesn't exist, the entry is expired or the cache cannot be read
   */
  get(key: string): CachedResponse | null {
    const now = Date.now()
    const db = this.tryGetDb()
    if (db === null) {
      const hit = this.memoryFallback.get(key)
      if (hit === undefined) return null
      if (hit.expiresAt <= now) {
        this.forgetInMemory(key)
        return null
      }
      return { data: hit.data, createdAt: hit.createdAt }
    }

    let result: CacheEntry | undefined
    try {
      result = this.getStmts(db).get.get(key, now) as CacheEntry | undefined
    } catch (error) {
      this.warn('read', key, error)
      return null
    }

    if (!result) return null

    return {
      data: result.response_data,
      createdAt: result.created_at
    }
  }

  /**
   * Set cache entry with TTL
   * Adds jitter to TTL to prevent thundering herd on expiration
   *
   * Never throws: the caller holds a good response, and failing to store it
   * (disk full, read-only or just closed database) must not lose it.
   *
   * @param key - Cache key (e.g., "vep:chr1:100:A:T")
   * @param data - JSON string to cache
   * @param ttlDays - Time-to-live in days (default 30)
   */
  set(key: string, data: string, ttlDays: number = DATABASE_CONFIG.CACHE_TTL_DAYS): void {
    if (data.length > MAX_CACHE_PAYLOAD_BYTES) return
    const now = Date.now()

    // Add TTL jitter: ±10% to spread expiration times
    // Prevents many cache entries expiring simultaneously
    const jitterFactor = 0.9 + Math.random() * 0.2 // 0.9 to 1.1
    const ttlMs = ttlDays * 24 * 60 * 60 * 1000 * jitterFactor
    const expiresAt = now + ttlMs

    const db = this.tryGetDb()
    if (db === null) {
      this.setInMemory(key, { data, createdAt: now, expiresAt })
      return
    }

    try {
      this.runWithoutLockWait(db, () => {
        this.getStmts(db).set.run(key, data, now, expiresAt)
        this.writesUntilPrune -= 1
        if (this.writesUntilPrune <= 0) {
          this.writesUntilPrune = WRITES_BETWEEN_PRUNES
          this.getStmts(db).cleanupExpired.run(now)
          this.getStmts(db).prune.run(
            MAX_SQLITE_CACHE_ENTRIES,
            this.limits.sqliteBytes ?? MAX_SQLITE_CACHE_BYTES
          )
        }
      })
    } catch (error) {
      this.warn('write', key, error)
    }
  }

  private setInMemory(key: string, entry: MemoryCacheEntry): void {
    const maxBytes = this.limits.memoryBytes ?? MAX_MEMORY_CACHE_BYTES
    this.forgetInMemory(key)
    this.memoryFallback.set(key, entry)
    this.memoryBytes += entry.data.length
    while (this.memoryFallback.size > MAX_MEMORY_CACHE_ENTRIES || this.memoryBytes > maxBytes) {
      const oldest = this.memoryFallback.keys().next().value
      if (oldest === undefined) break
      this.forgetInMemory(oldest)
    }
  }

  private forgetInMemory(key: string): void {
    this.memoryBytes -= this.memoryFallback.get(key)?.data.length ?? 0
    this.memoryFallback.delete(key)
  }

  private warn(action: 'read' | 'write', key: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    mainLogger.warn(`API cache ${action} failed for ${key.split(':')[0]}: ${message}`, 'api')
  }

  /**
   * A cache entry is only an optimisation: while an import/delete worker holds
   * the write lock it is skipped, instead of holding up the changes that users
   * make, which wait on the same connection.
   */
  private runWithoutLockWait(db: Database.Database, write: () => void): void {
    const previous = db.pragma('busy_timeout', { simple: true }) as number
    db.pragma('busy_timeout = 0')
    try {
      write()
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (typeof code !== 'string' || !code.startsWith('SQLITE_BUSY')) throw error
    } finally {
      db.pragma(`busy_timeout = ${previous}`)
    }
  }

  /**
   * Clear all cache entries with a specific prefix
   *
   * @param prefix - Key prefix ('vep:' or 'hpo:')
   * @returns Number of entries deleted
   */
  clearByPrefix(prefix: ApiCachePrefix): number {
    const db = this.tryGetDb()
    if (db === null) {
      let deleted = 0
      for (const k of [...this.memoryFallback.keys()]) {
        if (k.startsWith(prefix)) {
          this.forgetInMemory(k)
          deleted += 1
        }
      }
      return deleted
    }
    const result = this.getStmts(db).deleteByPrefix.run(`${prefix}%`)
    return result.changes
  }

  /**
   * Remove expired cache entries
   * Should be called periodically (e.g., on app startup)
   *
   * @returns Number of entries deleted
   */
  cleanupExpired(): number {
    const now = Date.now()
    const db = this.tryGetDb()
    if (db === null) {
      let deleted = 0
      for (const [k, entry] of this.memoryFallback.entries()) {
        if (entry.expiresAt <= now) {
          this.forgetInMemory(k)
          deleted += 1
        }
      }
      return deleted
    }
    let deleted = 0
    this.runWithoutLockWait(db, () => {
      deleted = this.getStmts(db).cleanupExpired.run(now).changes
    })
    return deleted
  }

  /**
   * Get cache statistics for settings page
   */
  getCacheStats(): CacheSizeInfo {
    const db = this.tryGetDb()
    if (db === null) {
      let vepCount = 0
      let hpoCount = 0
      let totalBytes = 0
      for (const [k, entry] of this.memoryFallback.entries()) {
        if (k.startsWith('vep:')) vepCount += 1
        else if (k.startsWith('hpo:')) hpoCount += 1
        totalBytes += entry.data.length
      }
      return { vepCount, hpoCount, totalBytes }
    }
    const result = this.getStmts(db).getCacheStats.get() as {
      vep_count: number | null
      hpo_count: number | null
      total_bytes: number | null
    }

    return {
      vepCount: result.vep_count ?? 0,
      hpoCount: result.hpo_count ?? 0,
      totalBytes: result.total_bytes ?? 0
    }
  }
}

const caches = new WeakMap<Database.Database, ApiCache>()

/** The cache in the database of this connection, for the thread that has it. */
export function apiCacheOf(db: Database.Database): ApiCache {
  let cache = caches.get(db)
  if (cache === undefined) caches.set(db, (cache = new ApiCache(db)))
  return cache
}
