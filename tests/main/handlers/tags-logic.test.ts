/**
 * Tags logic unit tests
 *
 * Tests the extracted tags-logic module directly with a real in-memory SQLite backend.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseService } from '../../../src/main/database/DatabaseService'
import * as tagsLogic from '../../../src/main/ipc/handlers/tags-logic'

describe('tags-logic', () => {
  let db: DatabaseService
  let getDb: () => DatabaseService
  let caseId: number
  let variantId: number

  const insertCase = (name: string): number => {
    const result = db.database
      .prepare(
        'INSERT INTO cases (name, file_path, file_size, variant_count, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(name, `/test/path/${name}.json`, 1000, 0, Date.now())
    return result.lastInsertRowid as number
  }

  const insertVariant = (
    cId: number,
    chr: string,
    pos: number,
    ref: string,
    alt: string
  ): number => {
    const result = db.database
      .prepare(
        'INSERT INTO variants (case_id, chr, pos, ref, alt, gt_num) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(cId, chr, pos, ref, alt, '0/1')
    return result.lastInsertRowid as number
  }

  beforeEach(() => {
    db = new DatabaseService(':memory:')
    db.database.exec('DELETE FROM tags') // start without the default tags (v55)
    getDb = () => db
    caseId = insertCase('Test Case')
    variantId = insertVariant(caseId, '1', 12345, 'A', 'G')
  })

  afterEach(() => {
    db.close()
  })

  describe('listTags', () => {
    it('returns all tags ordered by name (no pool)', async () => {
      db.tags.createTag('Zebra', '#000000')
      db.tags.createTag('Alpha', '#ffffff')

      const tags = (await tagsLogic.listTags(getDb)) as Array<{ name: string }>

      expect(tags.length).toBe(2)
      expect(tags[0].name).toBe('Alpha')
      expect(tags[1].name).toBe('Zebra')
    })

    it('returns empty array when no tags exist', async () => {
      const tags = await tagsLogic.listTags(getDb)
      expect(tags).toEqual([])
    })
  })

  describe('getUsageCount', () => {
    it('returns 0 for unused tag (no pool)', async () => {
      const tag = db.tags.createTag('Unused', '#ff0000')
      const count = await tagsLogic.getUsageCount(tag.id, getDb)
      expect(count).toBe(0)
    })

    it('returns correct count after assignment', async () => {
      const tag = db.tags.createTag('Used', '#ff0000')
      db.tags.assignVariantTag(caseId, variantId, tag.id)
      const count = await tagsLogic.getUsageCount(tag.id, getDb)
      expect(count).toBe(1)
    })
  })

  describe('getVariantTags', () => {
    it('retrieves assigned variant tags (no pool)', async () => {
      const tag = db.tags.createTag('Important', '#ff0000')
      db.tags.assignVariantTag(caseId, variantId, tag.id)

      const tags = (await tagsLogic.getVariantTags(caseId, variantId, getDb)) as Array<{
        name: string
      }>
      expect(tags.length).toBe(1)
      expect(tags[0].name).toBe('Important')
    })

    it('returns empty array after removal', async () => {
      const tag = db.tags.createTag('ToRemove', '#ff0000')
      db.tags.assignVariantTag(caseId, variantId, tag.id)
      db.tags.removeVariantTag(caseId, variantId, tag.id)

      const tags = (await tagsLogic.getVariantTags(caseId, variantId, getDb)) as Array<unknown>
      expect(tags.length).toBe(0)
    })
  })
})
