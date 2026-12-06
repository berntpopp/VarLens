import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  DatabaseService,
  NotFoundError,
  type Variant,
  type VariantFilter
} from '../../../src/main/database'

/**
 * Test utilities for variant operations
 */

/**
 * Create a test case in the database
 * @param db - DatabaseService instance
 * @param name - Case name
 * @returns Case ID
 */
function createTestCase(db: DatabaseService, name: string): number {
  return db.cases.createCase(name, `/path/to/${name}.vcf`, 1024)
}

/**
 * Create test variant data with varied values
 * @param count - Number of variants to generate
 * @param options - Optional customization
 * @returns Array of variant data without id and case_id
 */
function createTestVariants(
  count: number,
  options?: {
    genePrefix?: string
    consequence?: string
    gnomadAf?: number | null
    cadd?: number | null
    startPos?: number
  }
): Omit<Variant, 'id' | 'case_id'>[] {
  const variants: Omit<Variant, 'id' | 'case_id'>[] = []
  const genes = ['BRCA1', 'BRCA2', 'TP53', 'KRAS', 'EGFR']
  const consequences = [
    'missense_variant',
    'stop_gained',
    'frameshift_variant',
    'synonymous_variant'
  ]

  for (let i = 0; i < count; i++) {
    variants.push({
      chr: String((i % 22) + 1),
      pos: (options?.startPos ?? 10000) + i * 100,
      ref: 'A',
      alt: 'G',
      gene_symbol: options?.genePrefix ? `${options.genePrefix}${i % 3}` : genes[i % genes.length],
      consequence: options?.consequence ?? consequences[i % consequences.length],
      gnomad_af: options?.gnomadAf !== undefined ? options.gnomadAf : (i + 1) * 0.01,
      cadd: options?.cadd !== undefined ? options.cadd : 10 + (i % 30),
      clinvar: i % 2 === 0 ? 'pathogenic' : null
    })
  }

  return variants
}

/**
 * Insert annotation data for scope-dependent filter tests.
 * Requires at least 6 variants to be inserted first.
 * Returns the actual variant IDs queried from DB (safe regardless of auto-increment state).
 */
function createAnnotationFixtures(db: DatabaseService, caseId: number): number[] {
  const now = Date.now()

  // Get actual variant IDs from DB
  const rows = db.database
    .prepare('SELECT id FROM variants WHERE case_id = ? ORDER BY id LIMIT 6')
    .all(caseId) as { id: number }[]
  const variantIds = rows.map((r) => r.id)

  // Star variant 0 in case scope
  db.database
    .prepare(
      `INSERT INTO case_variant_annotations (case_id, variant_id, starred, per_case_comment, acmg_classification, created_at, updated_at)
       VALUES (?, ?, 1, NULL, NULL, ?, ?)`
    )
    .run(caseId, variantIds[0], now, now)

  // Comment on variant 1 in case scope
  db.database
    .prepare(
      `INSERT INTO case_variant_annotations (case_id, variant_id, starred, per_case_comment, acmg_classification, created_at, updated_at)
       VALUES (?, ?, 0, 'test comment', NULL, ?, ?)`
    )
    .run(caseId, variantIds[1], now, now)

  // ACMG classify variant 2 in case scope
  db.database
    .prepare(
      `INSERT INTO case_variant_annotations (case_id, variant_id, starred, per_case_comment, acmg_classification, created_at, updated_at)
       VALUES (?, ?, 0, NULL, 'Pathogenic', ?, ?)`
    )
    .run(caseId, variantIds[2], now, now)

  // Global star on variant 3 (only visible in 'all' scope)
  const v3 = db.database
    .prepare('SELECT chr, pos, ref, alt FROM variants WHERE id = ?')
    .get(variantIds[3]) as { chr: string; pos: number; ref: string; alt: string }
  db.database
    .prepare(
      `INSERT INTO variant_annotations (chr, pos, ref, alt, genome_build, starred, global_comment, acmg_classification, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'GRCh38', 1, NULL, NULL, ?, ?)`
    )
    .run(v3.chr, v3.pos, v3.ref, v3.alt, now, now)

  // Global comment on variant 4
  const v4 = db.database
    .prepare('SELECT chr, pos, ref, alt FROM variants WHERE id = ?')
    .get(variantIds[4]) as { chr: string; pos: number; ref: string; alt: string }
  db.database
    .prepare(
      `INSERT INTO variant_annotations (chr, pos, ref, alt, genome_build, starred, global_comment, acmg_classification, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'GRCh38', 0, 'global note', NULL, ?, ?)`
    )
    .run(v4.chr, v4.pos, v4.ref, v4.alt, now, now)

  // Global ACMG on variant 5
  const v5 = db.database
    .prepare('SELECT chr, pos, ref, alt FROM variants WHERE id = ?')
    .get(variantIds[5]) as { chr: string; pos: number; ref: string; alt: string }
  db.database
    .prepare(
      `INSERT INTO variant_annotations (chr, pos, ref, alt, genome_build, starred, global_comment, acmg_classification, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'GRCh38', 0, NULL, 'Likely pathogenic', ?, ?)`
    )
    .run(v5.chr, v5.pos, v5.ref, v5.alt, now, now)

  return variantIds
}

/**
 * Insert tag fixtures for tag filter tests.
 * Returns the actual variant IDs and tag IDs.
 */
function createTagFixtures(
  db: DatabaseService,
  caseId: number
): { variantIds: number[]; tagId1: number; tagId2: number } {
  const rows = db.database
    .prepare('SELECT id FROM variants WHERE case_id = ? ORDER BY id LIMIT 3')
    .all(caseId) as { id: number }[]
  const variantIds = rows.map((r) => r.id)

  const tagCreatedAt = Date.now()
  const tagId1 = db.database
    .prepare(`INSERT INTO tags (name, color, created_at) VALUES ('candidate', '#ff0000', ?)`)
    .run(tagCreatedAt).lastInsertRowid as number
  const tagId2 = db.database
    .prepare(`INSERT INTO tags (name, color, created_at) VALUES ('reviewed', '#00ff00', ?)`)
    .run(tagCreatedAt).lastInsertRowid as number

  // variant 0 → tag1, variant 1 → tag2, variant 2 → both
  const tagNow = Date.now()
  db.database
    .prepare(
      `INSERT INTO variant_tags (case_id, variant_id, tag_id, created_at) VALUES (?, ?, ?, ?)`
    )
    .run(caseId, variantIds[0], tagId1, tagNow)
  db.database
    .prepare(
      `INSERT INTO variant_tags (case_id, variant_id, tag_id, created_at) VALUES (?, ?, ?, ?)`
    )
    .run(caseId, variantIds[1], tagId2, tagNow)
  db.database
    .prepare(
      `INSERT INTO variant_tags (case_id, variant_id, tag_id, created_at) VALUES (?, ?, ?, ?)`
    )
    .run(caseId, variantIds[2], tagId1, tagNow)
  db.database
    .prepare(
      `INSERT INTO variant_tags (case_id, variant_id, tag_id, created_at) VALUES (?, ?, ?, ?)`
    )
    .run(caseId, variantIds[2], tagId2, tagNow)

  return { variantIds, tagId1, tagId2 }
}

describe('Variant Operations', () => {
  let service: DatabaseService

  beforeEach(() => {
    service = new DatabaseService(':memory:')
  })

  afterEach(() => {
    service.close()
  })

  describe('insertVariantsBatch', () => {
    it('inserts variants and returns count', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(10)

      const count = service.variants.insertVariantsBatch(caseId, variants)

      expect(count).toBe(10)
    })

    it('updates case variant_count', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(25)

      service.variants.insertVariantsBatch(caseId, variants)

      const updatedCase = service.cases.getCase(caseId)
      expect(updatedCase.variant_count).toBe(25)
    })

    it('handles batch boundary (exactly BATCH_SIZE)', () => {
      // Test with smaller number to keep test fast, but verify logic works
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(100)

      const count = service.variants.insertVariantsBatch(caseId, variants)

      expect(count).toBe(100)
      expect(service.variants.getVariantCount(caseId)).toBe(100)
    })

    it('handles multiple batches', () => {
      // 101 variants would be 2 batches if BATCH_SIZE were 50
      // We're testing the loop logic with a smaller set
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(150)

      const count = service.variants.insertVariantsBatch(caseId, variants)

      expect(count).toBe(150)
      expect(service.variants.getVariantCount(caseId)).toBe(150)
    })

    it('throws NotFoundError for invalid case_id', () => {
      const variants = createTestVariants(5)

      expect(() => {
        service.variants.insertVariantsBatch(99999, variants)
      }).toThrow(NotFoundError)
    })

    it('maintains FTS5 index', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 10000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'UNIQUE_GENE_XYZ',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 25,
          clinvar: null
        }
      ]

      service.variants.insertVariantsBatch(caseId, variants)

      // Search for the unique gene symbol
      const results = service.variants.searchVariants(caseId, 'UNIQUE_GENE')
      expect(results.length).toBe(1)
      expect(results[0].gene_symbol).toBe('UNIQUE_GENE_XYZ')
    })
  })

  describe('bulk insert lifecycle', () => {
    it('beginBulkInsert/insertBatch/finishBulkInsert rebuilds FTS once', () => {
      const caseId = createTestCase(service, 'lifecycle-case')

      service.variants.beginBulkInsert()

      // Verify FTS triggers are dropped by checking sqlite_master
      const triggerCount = (
        service.database
          .prepare(
            `SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='trigger' AND name LIKE 'variants_fts%'`
          )
          .get() as { cnt: number }
      ).cnt
      expect(triggerCount).toBe(0)

      // Insert two batches with different gene symbols
      const batch1 = createTestVariants(5, { genePrefix: 'BATCH1_GENE', startPos: 1000 })
      const batch2 = createTestVariants(5, { genePrefix: 'BATCH2_GENE', startPos: 2000 })

      service.variants.insertBatch(batch1, caseId)
      service.variants.insertBatch(batch2, caseId)

      service.variants.finishBulkInsert(caseId, 10)

      // Verify FTS triggers are recreated
      const triggersAfter = (
        service.database
          .prepare(
            `SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='trigger' AND name LIKE 'variants_fts%'`
          )
          .get() as { cnt: number }
      ).cnt
      expect(triggersAfter).toBeGreaterThan(0)

      // Verify FTS search works across both batches
      const results1 = service.variants.searchVariants(caseId, 'BATCH1_GENE')
      expect(results1.length).toBe(5)

      const results2 = service.variants.searchVariants(caseId, 'BATCH2_GENE')
      expect(results2.length).toBe(5)

      // Verify variant count is correct
      expect(service.variants.getVariantCount(caseId)).toBe(10)
    })

    it('insertVariantsBatch still works for single-batch calls (backward compat)', () => {
      const caseId = createTestCase(service, 'compat-case')
      const variants = [
        {
          chr: '1',
          pos: 10000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'COMPAT_GENE_ABC',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 25,
          clinvar: null
        }
      ]

      const count = service.variants.insertVariantsBatch(caseId, variants)

      expect(count).toBe(1)

      // FTS should work immediately after the single call
      const results = service.variants.searchVariants(caseId, 'COMPAT_GENE')
      expect(results.length).toBe(1)
      expect(results[0].gene_symbol).toBe('COMPAT_GENE_ABC')

      // Case variant count should be updated
      const updatedCase = service.cases.getCase(caseId)
      expect(updatedCase.variant_count).toBe(1)
    })
  })

  describe('getVariantCount', () => {
    it('returns 0 for case with no variants', () => {
      const caseId = createTestCase(service, 'empty-case')

      const count = service.variants.getVariantCount(caseId)

      expect(count).toBe(0)
    })

    it('returns correct count', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(15)
      service.variants.insertVariantsBatch(caseId, variants)

      const count = service.variants.getVariantCount(caseId)

      expect(count).toBe(15)
    })
  })

  describe('getVariants pagination', () => {
    it('returns first page of results', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(100)
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId }, 20)

      expect(result.data.length).toBe(20)
    })

    it('returns second page with offset', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(50)
      service.variants.insertVariantsBatch(caseId, variants)

      const page1 = service.variants.getVariants({ case_id: caseId }, 20, 0)
      const page2 = service.variants.getVariants({ case_id: caseId }, 20, 20)

      expect(page2.data.length).toBe(20)
      // Different results on page 2
      expect(page2.data[0].id).not.toBe(page1.data[0].id)
      // All page2 items should be different from page1
      const page1Ids = new Set(page1.data.map((v) => v.id))
      for (const v of page2.data) {
        expect(page1Ids.has(v.id)).toBe(false)
      }
    })

    it('returns empty page when offset exceeds total', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(5)
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId }, 10, 100)
      expect(result.data).toHaveLength(0)
      expect(result.total_count).toBe(5)
    })

    it('total_count reflects all matching variants', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(100)
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId }, 20)

      expect(result.total_count).toBe(100)
    })

    it('returns empty result for case with no variants', () => {
      const caseId = createTestCase(service, 'empty-case')

      const result = service.variants.getVariants({ case_id: caseId }, 20)

      expect(result.data).toEqual([])
      expect(result.total_count).toBe(0)
    })
  })

  describe('getVariants filters', () => {
    it('filters by gene_symbol partial match', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'BRCA1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'BRCA2',
          consequence: 'missense_variant',
          gnomad_af: 0.02,
          cadd: 21,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'TP53',
          consequence: 'stop_gained',
          gnomad_af: 0.03,
          cadd: 22,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId, gene_symbol: 'BRCA' }, 20)

      expect(result.data.length).toBe(2)
      expect(result.data.every((v) => v.gene_symbol?.includes('BRCA'))).toBe(true)
    })

    it('filters by consequence exact match', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'GENE1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'GENE2',
          consequence: 'stop_gained',
          gnomad_af: 0.02,
          cadd: 21,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'GENE3',
          consequence: 'missense_variant',
          gnomad_af: 0.03,
          cadd: 22,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants(
        { case_id: caseId, consequence: 'missense_variant' },
        20
      )

      expect(result.data.length).toBe(2)
      expect(result.data.every((v) => v.consequence === 'missense_variant')).toBe(true)
    })

    it('filters by gnomad_af_max', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'GENE1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'GENE2',
          consequence: 'missense_variant',
          gnomad_af: 0.05,
          cadd: 21,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'GENE3',
          consequence: 'missense_variant',
          gnomad_af: 0.1,
          cadd: 22,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId, gnomad_af_max: 0.05 }, 20)

      expect(result.data.length).toBe(2)
      expect(result.data.every((v) => v.gnomad_af !== null && v.gnomad_af <= 0.05)).toBe(true)
    })

    it('includes null gnomad_af when filtering', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'GENE1',
          consequence: 'missense_variant',
          gnomad_af: null,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'GENE2',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 21,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'GENE3',
          consequence: 'missense_variant',
          gnomad_af: 0.1,
          cadd: 22,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId, gnomad_af_max: 0.05 }, 20)

      expect(result.data.length).toBe(2)
      // Should include the null AF variant
      expect(result.data.some((v) => v.gnomad_af === null)).toBe(true)
    })

    it('filters by cadd_min', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'GENE1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 10,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'GENE2',
          consequence: 'missense_variant',
          gnomad_af: 0.02,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'GENE3',
          consequence: 'missense_variant',
          gnomad_af: 0.03,
          cadd: 30,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId, cadd_min: 20 }, 20)

      expect(result.data.length).toBe(2)
      expect(result.data.every((v) => v.cadd !== null && v.cadd >= 20)).toBe(true)
    })

    it('includes null cadd when filtering by cadd_min (null = unknown)', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'GENE1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: null,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'GENE2',
          consequence: 'missense_variant',
          gnomad_af: 0.02,
          cadd: 25,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'GENE3',
          consequence: 'missense_variant',
          gnomad_af: 0.03,
          cadd: 30,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId, cadd_min: 20 }, 20)

      // NULL values should pass the filter (NULL = unknown = include by default)
      expect(result.data.length).toBe(3)
      // Should include both variants with CADD >= 20 AND the null CADD variant
      expect(result.data.some((v) => v.cadd === null)).toBe(true)
      expect(result.data.filter((v) => v.cadd !== null).every((v) => v.cadd! >= 20)).toBe(true)
    })

    it('combines multiple filters', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'BRCA1',
          consequence: 'missense_variant',
          gnomad_af: 0.001,
          cadd: 25,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'BRCA2',
          consequence: 'missense_variant',
          gnomad_af: 0.1,
          cadd: 25,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'TP53',
          consequence: 'stop_gained',
          gnomad_af: 0.001,
          cadd: 25,
          clinvar: null
        },
        {
          chr: '1',
          pos: 4000,
          ref: 'T',
          alt: 'C',
          gene_symbol: 'BRCA1',
          consequence: 'stop_gained',
          gnomad_af: 0.001,
          cadd: 15,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      // Filter: BRCA genes + AF <= 0.01 + CADD >= 20
      const filter: VariantFilter = {
        case_id: caseId,
        gene_symbol: 'BRCA',
        gnomad_af_max: 0.01,
        cadd_min: 20
      }
      const result = service.variants.getVariants(filter, 20)

      // Only first variant matches all criteria
      expect(result.data.length).toBe(1)
      expect(result.data[0].gene_symbol).toBe('BRCA1')
      expect(result.data[0].pos).toBe(1000)
    })
  })

  describe('searchVariants FTS5', () => {
    it('finds variants by gene_symbol prefix', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'BRCA1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'BRCA2',
          consequence: 'missense_variant',
          gnomad_af: 0.02,
          cadd: 21,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'TP53',
          consequence: 'stop_gained',
          gnomad_af: 0.03,
          cadd: 22,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const results = service.variants.searchVariants(caseId, 'BRC')

      expect(results.length).toBe(2)
      expect(results.every((v) => v.gene_symbol?.startsWith('BRC'))).toBe(true)
    })

    it('finds variants by consequence', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'GENE1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'GENE2',
          consequence: 'stop_gained',
          gnomad_af: 0.02,
          cadd: 21,
          clinvar: null
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'GENE3',
          consequence: 'frameshift_variant',
          gnomad_af: 0.03,
          cadd: 22,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const results = service.variants.searchVariants(caseId, 'stop')

      expect(results.length).toBe(1)
      expect(results[0].consequence).toBe('stop_gained')
    })

    it('returns results ordered by relevance', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'ABC',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        },
        {
          chr: '1',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'ABCDEF',
          consequence: 'missense_variant',
          gnomad_af: 0.02,
          cadd: 21,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      // BM25 scoring should return results (order depends on relevance)
      const results = service.variants.searchVariants(caseId, 'ABC')

      expect(results.length).toBe(2)
      // Both should be found - exact order depends on BM25 scoring
      expect(results.map((v) => v.gene_symbol).sort()).toEqual(['ABC', 'ABCDEF'])
    })

    it('returns empty array for no matches', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = createTestVariants(10)
      service.variants.insertVariantsBatch(caseId, variants)

      const results = service.variants.searchVariants(caseId, 'NONEXISTENT_GENE_ZZZZ')

      expect(results).toEqual([])
    })

    it('limits results', () => {
      const caseId = createTestCase(service, 'test-case')
      // Create many variants with same gene prefix
      const variants: Omit<Variant, 'id' | 'case_id'>[] = []
      for (let i = 0; i < 100; i++) {
        variants.push({
          chr: '1',
          pos: 1000 + i * 100,
          ref: 'A',
          alt: 'G',
          gene_symbol: `SEARCHABLE${i}`,
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        })
      }
      service.variants.insertVariantsBatch(caseId, variants)

      const results = service.variants.searchVariants(caseId, 'SEARCHABLE', 10)

      expect(results.length).toBe(10)
    })

    it('search is case-insensitive', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'BRCA1',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const results = service.variants.searchVariants(caseId, 'brca1')

      expect(results.length).toBe(1)
      expect(results[0].gene_symbol).toBe('BRCA1')
    })
  })

  describe('Edge cases', () => {
    it('handles variants with all null optional fields', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 10000,
          ref: 'A',
          alt: 'G',
          gene_symbol: null,
          consequence: null,
          gnomad_af: null,
          cadd: null,
          clinvar: null
        }
      ]

      const count = service.variants.insertVariantsBatch(caseId, variants)

      expect(count).toBe(1)

      const result = service.variants.getVariants({ case_id: caseId }, 20)
      expect(result.data.length).toBe(1)
      expect(result.data[0].gene_symbol).toBeNull()
      expect(result.data[0].consequence).toBeNull()
      expect(result.data[0].gnomad_af).toBeNull()
      expect(result.data[0].cadd).toBeNull()
    })

    it('handles special characters in search', () => {
      const caseId = createTestCase(service, 'test-case')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'NORMAL_GENE',
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      // These should not cause SQL injection or errors
      expect(() =>
        service.variants.searchVariants(caseId, "'; DROP TABLE variants; --")
      ).not.toThrow()
      expect(() => service.variants.searchVariants(caseId, '"quoted"')).not.toThrow()
      expect(() => service.variants.searchVariants(caseId, 'test*')).not.toThrow()
      expect(() => service.variants.searchVariants(caseId, 'test AND other')).not.toThrow()
    })
  })

  describe('getVariants sorting', () => {
    /**
     * Test all sortable columns to ensure they are in SORTABLE_COLUMNS mapping.
     * This test prevents the issue where frontend column keys don't match
     * backend SORTABLE_COLUMNS keys, causing "Invalid sort column rejected" errors.
     */
    it('should sort by all defined sortable columns', () => {
      const caseId = createTestCase(service, 'sorting-test')

      // Insert variants with diverse values to enable sorting
      const variants = [
        {
          chr: '2',
          pos: 200,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'BRCA2',
          consequence: 'HIGH',
          func: 'missense_variant',
          transcript: 'NM_000059',
          gt_num: '0/1',
          gnomad_af: 0.01,
          cadd: 25,
          qual: 100,
          hpo_sim_score: 0.8,
          clinvar: 'Pathogenic',
          moi: 'AD',
          omim_mim_number: '600185'
        },
        {
          chr: '1',
          pos: 100,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'BRCA1',
          consequence: 'MODERATE',
          func: 'synonymous_variant',
          transcript: 'NM_007294',
          gt_num: '1/1',
          gnomad_af: 0.05,
          cadd: 15,
          qual: 50,
          hpo_sim_score: 0.5,
          clinvar: 'Benign',
          moi: 'AR',
          omim_mim_number: '113705'
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      // All columns that should be in DatabaseService SORTABLE_COLUMNS
      const sortableColumns = [
        'chr',
        'pos',
        'gene_symbol',
        'omim_mim_number',
        'func',
        'consequence',
        'transcript',
        'cdna',
        'aa_change',
        'gt_num',
        'gnomad_af',
        'cadd',
        'qual',
        'hpo_sim_score',
        'clinvar',
        'moi'
      ]

      for (const column of sortableColumns) {
        // Test ascending sort - should not throw
        const resultAsc = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
          { key: column, order: 'asc' }
        ])
        expect(
          resultAsc.data.length,
          `Sort by ${column} ASC should return results`
        ).toBeGreaterThan(0)

        // Test descending sort - should not throw
        const resultDesc = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
          { key: column, order: 'desc' }
        ])
        expect(
          resultDesc.data.length,
          `Sort by ${column} DESC should return results`
        ).toBeGreaterThan(0)
      }
    })

    // Note: Invalid sort column test removed because the MainLogger uses BrowserWindow
    // which is not available in the test environment. The important test is that all
    // valid sortable columns work correctly (tested above).

    it('should sort correctly by position ascending', () => {
      const caseId = createTestCase(service, 'pos-sort-test')
      const variants = [
        { chr: '1', pos: 300, ref: 'A', alt: 'G' },
        { chr: '1', pos: 100, ref: 'C', alt: 'T' },
        { chr: '1', pos: 200, ref: 'G', alt: 'A' }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
        { key: 'pos', order: 'asc' }
      ])

      expect(result.data[0].pos).toBe(100)
      expect(result.data[1].pos).toBe(200)
      expect(result.data[2].pos).toBe(300)
    })

    it('should sort correctly by position descending', () => {
      const caseId = createTestCase(service, 'pos-sort-desc-test')
      const variants = [
        { chr: '1', pos: 300, ref: 'A', alt: 'G' },
        { chr: '1', pos: 100, ref: 'C', alt: 'T' },
        { chr: '1', pos: 200, ref: 'G', alt: 'A' }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const result = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
        { key: 'pos', order: 'desc' }
      ])

      expect(result.data[0].pos).toBe(300)
      expect(result.data[1].pos).toBe(200)
      expect(result.data[2].pos).toBe(100)
    })

    it('should sort NULL values last when sorting ascending', () => {
      const caseId = createTestCase(service, 'null-sort-asc')
      service.variants.insertVariantsBatch(caseId, [
        { chr: '1', pos: 100, ref: 'A', alt: 'G', cadd: null },
        { chr: '1', pos: 200, ref: 'C', alt: 'T', cadd: 30 },
        { chr: '1', pos: 300, ref: 'G', alt: 'A', cadd: 10 }
      ])

      const result = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
        { key: 'cadd', order: 'asc' }
      ])

      // Non-null values first in ascending order, then nulls last
      expect(result.data[0].cadd).toBe(10)
      expect(result.data[1].cadd).toBe(30)
      expect(result.data[2].cadd).toBeNull()
    })

    it('should sort NULL values last when sorting descending', () => {
      const caseId = createTestCase(service, 'null-sort-desc')
      service.variants.insertVariantsBatch(caseId, [
        { chr: '1', pos: 100, ref: 'A', alt: 'G', cadd: null },
        { chr: '1', pos: 200, ref: 'C', alt: 'T', cadd: 30 },
        { chr: '1', pos: 300, ref: 'G', alt: 'A', cadd: 10 }
      ])

      const result = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
        { key: 'cadd', order: 'desc' }
      ])

      // Non-null values first in descending order, then nulls last
      expect(result.data[0].cadd).toBe(30)
      expect(result.data[1].cadd).toBe(10)
      expect(result.data[2].cadd).toBeNull()
    })

    it('should sort NULL gnomad_af values last in both directions', () => {
      const caseId = createTestCase(service, 'null-gnomad-sort')
      service.variants.insertVariantsBatch(caseId, [
        { chr: '1', pos: 100, ref: 'A', alt: 'G', gnomad_af: null },
        { chr: '1', pos: 200, ref: 'C', alt: 'T', gnomad_af: 0.05 },
        { chr: '1', pos: 300, ref: 'G', alt: 'A', gnomad_af: 0.001 }
      ])

      // Ascending
      const ascResult = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
        { key: 'gnomad_af', order: 'asc' }
      ])
      expect(ascResult.data[0].gnomad_af).toBe(0.001)
      expect(ascResult.data[1].gnomad_af).toBe(0.05)
      expect(ascResult.data[2].gnomad_af).toBeNull()

      // Descending
      const descResult = service.variants.getVariants({ case_id: caseId }, 20, undefined, [
        { key: 'gnomad_af', order: 'desc' }
      ])
      expect(descResult.data[0].gnomad_af).toBe(0.05)
      expect(descResult.data[1].gnomad_af).toBe(0.001)
      expect(descResult.data[2].gnomad_af).toBeNull()
    })
  })

  describe('column_filters', () => {
    it('should filter by text column with partial match', () => {
      const caseId = createTestCase(service, 'col-filter-text')
      service.variants.insertVariantsBatch(caseId, [
        { chr: '1', pos: 100, ref: 'A', alt: 'G', gene_symbol: 'BRCA1' },
        { chr: '1', pos: 200, ref: 'C', alt: 'T', gene_symbol: 'BRCA2' },
        { chr: '1', pos: 300, ref: 'G', alt: 'A', gene_symbol: 'TP53' }
      ])

      const result = service.variants.getVariants(
        { case_id: caseId, column_filters: { gene_symbol: { operator: 'like', value: 'BRCA' } } },
        20
      )
      expect(result.total_count).toBe(2)
      expect(result.data.every((v) => v.gene_symbol?.includes('BRCA'))).toBe(true)
    })

    it('should filter by numeric column using text LIKE', () => {
      const caseId = createTestCase(service, 'col-filter-numeric')
      service.variants.insertVariantsBatch(caseId, [
        { chr: '1', pos: 100, ref: 'A', alt: 'G', cadd: 25.3 },
        { chr: '1', pos: 200, ref: 'C', alt: 'T', cadd: 15.1 },
        { chr: '1', pos: 300, ref: 'G', alt: 'A', cadd: 25.7 }
      ])

      const result = service.variants.getVariants(
        { case_id: caseId, column_filters: { cadd: { operator: 'like', value: '25' } } },
        20
      )
      expect(result.total_count).toBe(2)
    })

    it('should combine multiple column filters with AND logic', () => {
      const caseId = createTestCase(service, 'col-filter-combo')
      service.variants.insertVariantsBatch(caseId, [
        { chr: '1', pos: 100, ref: 'A', alt: 'G', gene_symbol: 'BRCA1', clinvar: 'Pathogenic' },
        { chr: '1', pos: 200, ref: 'C', alt: 'T', gene_symbol: 'BRCA2', clinvar: 'Benign' },
        { chr: '1', pos: 300, ref: 'G', alt: 'A', gene_symbol: 'TP53', clinvar: 'Pathogenic' }
      ])

      const result = service.variants.getVariants(
        {
          case_id: caseId,
          column_filters: {
            gene_symbol: { operator: 'like', value: 'BRCA' },
            clinvar: { operator: 'like', value: 'Pathogenic' }
          }
        },
        20
      )
      expect(result.total_count).toBe(1)
      expect(result.data[0].gene_symbol).toBe('BRCA1')
    })

    it('should safely ignore unknown column keys', () => {
      const caseId = createTestCase(service, 'col-filter-unknown')
      service.variants.insertVariantsBatch(caseId, [{ chr: '1', pos: 100, ref: 'A', alt: 'G' }])

      const result = service.variants.getVariants(
        {
          case_id: caseId,
          column_filters: { nonexistent_column: { operator: 'like', value: 'test' } }
        },
        20
      )
      expect(result.total_count).toBe(1)
    })

    it('should skip empty string filter values', () => {
      const caseId = createTestCase(service, 'col-filter-empty')
      service.variants.insertVariantsBatch(caseId, [
        { chr: '1', pos: 100, ref: 'A', alt: 'G', gene_symbol: 'BRCA1' },
        { chr: '1', pos: 200, ref: 'C', alt: 'T', gene_symbol: 'TP53' }
      ])

      const result = service.variants.getVariants(
        { case_id: caseId, column_filters: { gene_symbol: { operator: 'like', value: '' } } },
        20
      )
      expect(result.total_count).toBe(2)
    })
  })

  describe('scope-dependent annotation filters', () => {
    let caseId: number
    let variantIds: number[]

    beforeEach(() => {
      caseId = createTestCase(service, 'annotation-test')
      const variants = createTestVariants(10)
      service.variants.insertVariantsBatch(caseId, variants)
      variantIds = createAnnotationFixtures(service, caseId)
    })

    it('starred_only with case scope returns only case-starred variants', () => {
      const result = service.variants.getVariants(
        { case_id: caseId, starred_only: true, annotation_scope: 'case' },
        100
      )
      expect(result.data.length).toBe(1)
      expect(result.data[0].id).toBe(variantIds[0])
    })

    it('starred_only with all scope returns case-starred AND globally-starred', () => {
      const result = service.variants.getVariants(
        { case_id: caseId, starred_only: true, annotation_scope: 'all' },
        100
      )
      expect(result.data.length).toBe(2)
      const ids = result.data.map((v) => v.id)
      expect(ids).toContain(variantIds[0])
      expect(ids).toContain(variantIds[3])
    })

    it('has_comment with case scope returns only case-commented variants', () => {
      const result = service.variants.getVariants(
        { case_id: caseId, has_comment: true, annotation_scope: 'case' },
        100
      )
      expect(result.data.length).toBe(1)
      expect(result.data[0].id).toBe(variantIds[1])
    })

    it('has_comment with all scope returns case-commented AND globally-commented', () => {
      const result = service.variants.getVariants(
        { case_id: caseId, has_comment: true, annotation_scope: 'all' },
        100
      )
      expect(result.data.length).toBe(2)
      const ids = result.data.map((v) => v.id)
      expect(ids).toContain(variantIds[1])
      expect(ids).toContain(variantIds[4])
    })

    it('acmg_classifications with case scope filters by case annotation only', () => {
      const result = service.variants.getVariants(
        { case_id: caseId, acmg_classifications: ['Pathogenic'], annotation_scope: 'case' },
        100
      )
      expect(result.data.length).toBe(1)
      expect(result.data[0].id).toBe(variantIds[2])
    })

    it('acmg_classifications with all scope includes global annotations', () => {
      const result = service.variants.getVariants(
        {
          case_id: caseId,
          acmg_classifications: ['Pathogenic', 'Likely pathogenic'],
          annotation_scope: 'all'
        },
        100
      )
      expect(result.data.length).toBe(2)
      const ids = result.data.map((v) => v.id)
      expect(ids).toContain(variantIds[2])
      expect(ids).toContain(variantIds[5])
    })
  })

  describe('tag filters', () => {
    it('filters by single tag', () => {
      const caseId = createTestCase(service, 'tag-test')
      service.variants.insertVariantsBatch(caseId, createTestVariants(10))
      const { variantIds, tagId1 } = createTagFixtures(service, caseId)

      const result = service.variants.getVariants({ case_id: caseId, tag_ids: [tagId1] }, 100)
      expect(result.data.length).toBe(2)
      const ids = result.data.map((v) => v.id)
      expect(ids).toContain(variantIds[0])
      expect(ids).toContain(variantIds[2])
    })

    it('filters by multiple tags (OR logic)', () => {
      const caseId = createTestCase(service, 'tag-test-2')
      service.variants.insertVariantsBatch(caseId, createTestVariants(10))
      const { tagId1, tagId2 } = createTagFixtures(service, caseId)

      const result = service.variants.getVariants(
        { case_id: caseId, tag_ids: [tagId1, tagId2] },
        100
      )
      expect(result.data.length).toBe(3)
    })
  })

  describe('exact variant match filters', () => {
    it('filters by chr, pos, ref, alt', () => {
      const caseId = createTestCase(service, 'exact-match')
      service.variants.insertVariantsBatch(caseId, createTestVariants(5))

      const result = service.variants.getVariants(
        { case_id: caseId, chr: '1', pos: 10000, ref: 'A', alt: 'G' },
        100
      )
      expect(result.data.length).toBe(1)
      expect(result.data[0].chr).toBe('1')
      expect(result.data[0].pos).toBe(10000)
    })
  })

  describe('consequence mutual exclusivity', () => {
    it('consequences array takes precedence over single consequence', () => {
      const caseId = createTestCase(service, 'consequence-test')
      service.variants.insertVariantsBatch(caseId, createTestVariants(10))

      const result = service.variants.getVariants(
        {
          case_id: caseId,
          consequence: 'missense_variant',
          consequences: ['stop_gained', 'frameshift_variant']
        },
        100
      )
      expect(
        result.data.every((v) => ['stop_gained', 'frameshift_variant'].includes(v.consequence!))
      ).toBe(true)
      expect(result.data.some((v) => v.consequence === 'missense_variant')).toBe(false)
    })
  })

  describe('combined filters', () => {
    it('applies multiple filter types simultaneously', () => {
      const caseId = createTestCase(service, 'combined-test')
      service.variants.insertVariantsBatch(caseId, createTestVariants(20))

      const result = service.variants.getVariants(
        {
          case_id: caseId,
          consequences: ['missense_variant'],
          gnomad_af_max: 0.05,
          clinvars: ['pathogenic']
        },
        100
      )
      for (const v of result.data) {
        expect(v.consequence).toBe('missense_variant')
        expect(v.gnomad_af === null || v.gnomad_af <= 0.05).toBe(true)
        expect(v.clinvar).toBe('pathogenic')
      }
    })
  })

  describe('getFilterOptions', () => {
    it('returns correct structure with consequences, funcs, clinvars, ranges, and columnMeta', () => {
      const caseId = createTestCase(service, 'filter-opts')
      const variants = [
        {
          chr: '1',
          pos: 1000,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'BRCA1',
          consequence: 'missense_variant',
          gnomad_af: 0.001,
          cadd: 25.5,
          clinvar: 'pathogenic',
          func: 'exonic',
          qual: 100,
          hpo_sim_score: 0.8,
          gt_num: '0/1',
          transcript: 'NM_001',
          cdna: 'c.100A>G',
          aa_change: 'p.Thr34Ala',
          moi: 'AD'
        },
        {
          chr: '2',
          pos: 2000,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'TP53',
          consequence: 'stop_gained',
          gnomad_af: 0.05,
          cadd: 35.0,
          clinvar: 'likely_pathogenic',
          func: 'splicing',
          qual: 200,
          hpo_sim_score: 0.6,
          gt_num: '1/1',
          transcript: 'NM_002',
          cdna: 'c.200C>T',
          aa_change: 'p.Arg67Ter',
          moi: 'AR'
        },
        {
          chr: '1',
          pos: 3000,
          ref: 'G',
          alt: 'A',
          gene_symbol: 'BRCA1',
          consequence: 'missense_variant',
          gnomad_af: null,
          cadd: null,
          clinvar: null,
          func: 'exonic',
          qual: null,
          hpo_sim_score: null,
          gt_num: '0/1',
          transcript: 'NM_001',
          cdna: 'c.300G>A',
          aa_change: 'p.Gly100Asp',
          moi: 'AD'
        }
      ]
      service.variants.insertVariantsBatch(caseId, variants)

      const opts = service.variants.getFilterOptions(caseId)

      // Top-level arrays
      expect(opts.consequences.sort()).toEqual(['missense_variant', 'stop_gained'])
      expect(opts.funcs.sort()).toEqual(['exonic', 'splicing'])
      // Offered as the configured ClinVar categories, not as stored spellings (#469).
      expect(opts.clinvars).toEqual(['Pathogenic', 'Likely pathogenic'])

      // Numeric ranges
      expect(opts.minCadd).toBe(25.5)
      expect(opts.maxCadd).toBe(35.0)
      expect(opts.minGnomadAf).toBe(0.001)
      expect(opts.maxGnomadAf).toBe(0.05)

      // columnMeta array should have entries for all SORTABLE_COLUMNS (16 columns)
      // 22 entries: 16 pre-v25 sortable columns + 5 new (variant_type, end_pos,
      // sv_type, sv_length, caller) added to SORTABLE_COLUMNS in migration v25,
      // + hpo_match (#580).
      expect(opts.columnMeta).toHaveLength(22)

      // Check a specific numeric column
      const caddMeta = opts.columnMeta.find((m) => m.key === 'cadd')
      expect(caddMeta).toBeDefined()
      expect(caddMeta!.dataType).toBe('numeric')
      expect(caddMeta!.distinctCount).toBe(2)
      expect(caddMeta!.min).toBe(25.5)
      expect(caddMeta!.max).toBe(35.0)
      expect(caddMeta!.distinctValues).toBeDefined()
      expect(caddMeta!.distinctValues!.sort()).toEqual(['25.5', '35.0'].sort())

      // Check a text column
      const geneMeta = opts.columnMeta.find((m) => m.key === 'gene_symbol')
      expect(geneMeta).toBeDefined()
      expect(geneMeta!.dataType).toBe('text')
      expect(geneMeta!.distinctCount).toBe(2)
      expect(geneMeta!.distinctValues).toBeDefined()
      expect(geneMeta!.distinctValues!.sort()).toEqual(['BRCA1', 'TP53'])

      // Column with all-null values should have distinctCount 0 and no distinctValues
      // (hpo_sim_score has 2 non-null values, so check a different pattern)
      const hpoMeta = opts.columnMeta.find((m) => m.key === 'hpo_sim_score')
      expect(hpoMeta).toBeDefined()
      expect(hpoMeta!.dataType).toBe('numeric')
      expect(hpoMeta!.distinctCount).toBe(2)
    })

    it('returns empty arrays for case with no variants', () => {
      const caseId = createTestCase(service, 'empty-filter-opts')

      const opts = service.variants.getFilterOptions(caseId)

      expect(opts.consequences).toEqual([])
      expect(opts.funcs).toEqual([])
      expect(opts.clinvars).toEqual([])
      expect(opts.minCadd).toBeNull()
      expect(opts.maxCadd).toBeNull()
      expect(opts.minGnomadAf).toBeNull()
      expect(opts.maxGnomadAf).toBeNull()
      // 22 entries: 16 pre-v25 sortable columns + 5 new (variant_type, end_pos,
      // sv_type, sv_length, caller) added to SORTABLE_COLUMNS in migration v25,
      // + hpo_match (#580).
      expect(opts.columnMeta).toHaveLength(22)
      expect(opts.columnMeta.every((m) => m.distinctCount === 0)).toBe(true)
    })

    it('does not populate distinctValues when cardinality exceeds threshold', () => {
      const caseId = createTestCase(service, 'high-card')
      // Create 60 variants with unique gene symbols (exceeds DISTINCT_THRESHOLD of 50)
      const variants: Omit<Variant, 'id' | 'case_id'>[] = []
      for (let i = 0; i < 60; i++) {
        variants.push({
          chr: '1',
          pos: 1000 + i * 100,
          ref: 'A',
          alt: 'G',
          gene_symbol: `GENE_${String(i).padStart(3, '0')}`,
          consequence: 'missense_variant',
          gnomad_af: 0.01,
          cadd: 20,
          clinvar: null
        })
      }
      service.variants.insertVariantsBatch(caseId, variants)

      const opts = service.variants.getFilterOptions(caseId)

      const geneMeta = opts.columnMeta.find((m) => m.key === 'gene_symbol')
      expect(geneMeta).toBeDefined()
      // Distinct count is capped at DISTINCT_THRESHOLD + 1 (51) to bound memory on WGS cases
      expect(geneMeta!.distinctCount).toBe(51)
      expect(geneMeta!.distinctValues).toBeUndefined()
    })
  })

  describe('getExportCount', () => {
    it('returns count matching filter without loading data', () => {
      const caseId = createTestCase(service, 'count-test')
      service.variants.insertVariantsBatch(caseId, createTestVariants(20))

      const count = service.variants.getExportCount({
        case_id: caseId,
        consequences: ['missense_variant']
      })
      const fullResult = service.variants.getVariants(
        { case_id: caseId, consequences: ['missense_variant'] },
        1000
      )
      expect(count).toBe(fullResult.total_count)
    })

    it('returns total count with no filters', () => {
      const caseId = createTestCase(service, 'count-test-all')
      service.variants.insertVariantsBatch(caseId, createTestVariants(15))

      const count = service.variants.getExportCount({ case_id: caseId })
      expect(count).toBe(15)
    })
  })
})
