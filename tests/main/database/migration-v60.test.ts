/** Migration v60: the redundant indexes go, and every lookup they served stays indexed. */
import Database from 'better-sqlite3-multiple-ciphers'
import { beforeEach, describe, expect, it } from 'vitest'
import { LATEST_SQLITE_SCHEMA_VERSION, runMigrations } from '../../../src/main/database/migrations'
import { initializeSchema } from '../../../src/main/database/schema'

const DROPPED: Record<string, string> = {
  idx_variants_pos: 'variants(chr, pos)',
  idx_variants_chr_pos_ref_alt: 'variants(chr, pos, ref, alt)',
  idx_variants_type: 'variants(variant_type)',
  idx_variants_gene_notnull: 'variants(gene_symbol) WHERE gene_symbol IS NOT NULL',
  idx_vt_variant_id: 'variant_transcripts(variant_id)',
  idx_variant_annotations_coords: 'variant_annotations(chr, pos, ref, alt)'
}

describe('migration v60: redundant indexes', () => {
  let db: InstanceType<typeof Database>

  beforeEach(() => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
  })

  const indexNames = (): string[] =>
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
      .pluck()
      .all() as string[]
  const leftOver = (): string[] => indexNames().filter((name) => name in DROPPED)

  it('a new database has none of them', () => {
    expect(leftOver()).toEqual([])
  })

  it('an upgraded database loses them and ends like a new one', () => {
    const fresh = indexNames()
    for (const [name, on] of Object.entries(DROPPED)) db.exec(`CREATE INDEX ${name} ON ${on}`)
    db.pragma('user_version = 59')
    expect(leftOver()).toHaveLength(6)

    runMigrations(db)
    expect(indexNames()).toEqual(fresh)
    // Every app start runs the schema script again: it must not bring them back.
    initializeSchema(db)
    expect(indexNames()).toEqual(fresh)
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })

  it.each([
    ['variants', 'chr = 1 AND pos BETWEEN 1 AND 2'],
    ['variants', "chr = '1' AND pos = 1 AND ref = 'A' AND alt = 'G'"],
    ['variants', "variant_type = 'sv'"],
    ['variants', "gene_symbol = 'G' AND gene_symbol IS NOT NULL"],
    ['variant_transcripts', 'variant_id = 1'],
    ['variant_annotations', "chr = '1' AND pos = 1 AND ref = 'A' AND alt = 'G'"]
  ])('%s WHERE %s is still an index search', (table, where) => {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE ${where}`).all() as {
      detail: string
    }[]
    expect(plan.map((step) => step.detail).join('; ')).toMatch(
      /^SEARCH \w+ USING (COVERING )?INDEX/
    )
  })
})
