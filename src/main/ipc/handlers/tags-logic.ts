/**
 * Pure business logic for tags IPC read handlers.
 *
 * Write operations route directly through the session write executor in
 * `tags.ts`. Read helpers take explicit dependencies (db, pool) and never
 * touch IPC/Electron APIs directly.
 */
import type { DatabaseService } from '../../database/DatabaseService'
import type { DbPool } from '../../database/DbPool'

/**
 * List all tags. Uses pool if available.
 */
export async function listTags(
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null
): Promise<unknown> {
  const pool = getDbPool?.()
  if (pool) {
    return await pool.run({ type: 'tags:list' as const, params: [] })
  }
  const db = getDb()
  return db.tags.listTags()
}

/**
 * Get tag usage count. Uses pool if available.
 */
export async function getUsageCount(
  tagId: number,
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null
): Promise<unknown> {
  const pool = getDbPool?.()
  if (pool) {
    return await pool.run({ type: 'tags:getUsageCount' as const, params: [tagId] })
  }
  const db = getDb()
  return db.tags.getTagUsageCount(tagId)
}

/**
 * Get all tags for a case-variant pair. Uses pool if available.
 */
export async function getVariantTags(
  caseId: number,
  variantId: number,
  getDb: () => DatabaseService,
  getDbPool?: () => DbPool | null
): Promise<unknown> {
  const pool = getDbPool?.()
  if (pool) {
    return await pool.run({
      type: 'tags:getVariantTags' as const,
      params: [caseId, variantId]
    })
  }
  const db = getDb()
  return db.tags.getVariantTags(caseId, variantId)
}
