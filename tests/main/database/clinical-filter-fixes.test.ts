import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { DatabaseService } from '../../../src/main/database/DatabaseService'
import { severityFilterSql } from '../../../src/shared/filters/severity-filter'
import { buildBaseWhere } from '../../../src/main/database/variant-where-builder'
import { toPostgresFragment } from '../../../src/main/storage/postgres/PostgresAssociationDataBuilder'
import { carrierTotalsSql } from '../../../src/main/storage/postgres/postgres-carrier-totals'

describe('Clinical SQL filter & search regressions (F-02, F-03, F-04, F-07, F-12, F-36a)', () => {
  let svc: DatabaseService

  beforeEach(() => {
    svc = new DatabaseService(':memory:')
  })

  afterEach(() => {
    svc.close()
  })

  it('finds single-token chr:pos queries in SQLite Case View (F-02)', () => {
    const caseId = svc.cases.createCase('case-coord', '/tmp/a.vcf', 100)
    svc.variants.insertVariantsBatch(caseId, [
      {
        chr: 'chr1',
        pos: 12345,
        ref: 'A',
        alt: 'G',
        gene_symbol: 'BRCA1',
        consequence: 'HIGH',
        gnomad_af: 0.0001
      }
    ])

    expect(
      svc.variants.getVariants({ case_id: caseId, search_query: 'chr1:12345' }, 50).total_count
    ).toBe(1)
    expect(
      svc.variants.getVariants({ case_id: caseId, search_query: '1:12345' }, 50).total_count
    ).toBe(1)
  })

  it('scopes trio compound_het pairing to active-filter-qualifying rows only (F-03)', () => {
    const probandId = svc.cases.createCase('proband', '/tmp/p.vcf', 100)
    const fatherId = svc.cases.createCase('father', '/tmp/f.vcf', 100)
    const motherId = svc.cases.createCase('mother', '/tmp/m.vcf', 100)

    const group = svc.analysisGroups.createGroup('trio-ch', 'family')
    svc.analysisGroups.addMember(group.id, probandId, 'proband', 'affected')
    svc.analysisGroups.addMember(group.id, fatherId, 'father', 'unaffected')
    svc.analysisGroups.addMember(group.id, motherId, 'mother', 'unaffected')

    svc.variants.insertVariantsBatch(probandId, [
      {
        chr: 'chr7',
        pos: 1000,
        ref: 'A',
        alt: 'G',
        gene_symbol: 'CFTR',
        gt_num: '0/1',
        gnomad_af: 0.0001
      },
      {
        chr: 'chr7',
        pos: 2000,
        ref: 'C',
        alt: 'T',
        gene_symbol: 'CFTR',
        gt_num: '0/1',
        gnomad_af: 0.5
      }
    ])
    svc.variants.insertVariantsBatch(fatherId, [
      {
        chr: 'chr7',
        pos: 1000,
        ref: 'A',
        alt: 'G',
        gene_symbol: 'CFTR',
        gt_num: '0/1',
        gnomad_af: 0.0001
      }
    ])
    svc.variants.insertVariantsBatch(motherId, [
      {
        chr: 'chr7',
        pos: 2000,
        ref: 'C',
        alt: 'T',
        gene_symbol: 'CFTR',
        gt_num: '0/1',
        gnomad_af: 0.5
      }
    ])

    // Common maternal variant is filtered out by gnomad_af_max -> must NOT form a trio compound_het pair
    const filtered = svc.variants.getVariants(
      {
        case_id: probandId,
        analysis_group_id: group.id,
        gnomad_af_max: 0.01,
        inheritance_modes: ['compound_het']
      },
      50
    )
    expect(filtered.total_count).toBe(0)

    // Without AF filter, both variants qualify and form a valid trans pair
    const unfiltered = svc.variants.getVariants(
      {
        case_id: probandId,
        analysis_group_id: group.id,
        inheritance_modes: ['compound_het']
      },
      50
    )
    expect(unfiltered.total_count).toBe(2)
  })

  it('includes pseudoautosomal chrX homozygous variants in autosomal_recessive (F-07)', () => {
    const probandId = svc.cases.createCase('par-proband', '/tmp/p.vcf', 100)
    const fatherId = svc.cases.createCase('par-father', '/tmp/f.vcf', 100)
    const motherId = svc.cases.createCase('par-mother', '/tmp/m.vcf', 100)

    const group = svc.analysisGroups.createGroup('trio-par', 'family')
    svc.analysisGroups.addMember(group.id, probandId, 'proband', 'affected')
    svc.analysisGroups.addMember(group.id, fatherId, 'father', 'unaffected')
    svc.analysisGroups.addMember(group.id, motherId, 'mother', 'unaffected')

    // GRCh38 PAR1 on chrX (10001..2781479)
    svc.variants.insertVariantsBatch(probandId, [
      { chr: 'chrX', pos: 600000, ref: 'G', alt: 'A', gene_symbol: 'SHOX', gt_num: '1/1' }
    ])
    svc.variants.insertVariantsBatch(fatherId, [
      { chr: 'chrX', pos: 600000, ref: 'G', alt: 'A', gene_symbol: 'SHOX', gt_num: '0/1' }
    ])
    svc.variants.insertVariantsBatch(motherId, [
      { chr: 'chrX', pos: 600000, ref: 'G', alt: 'A', gene_symbol: 'SHOX', gt_num: '0/1' }
    ])

    const res = svc.variants.getVariants(
      {
        case_id: probandId,
        analysis_group_id: group.id,
        inheritance_modes: ['autosomal_recessive']
      },
      50
    )
    expect(res.data.map((r) => r.gene_symbol)).toEqual(['SHOX'])
  })

  it('does not drop NULL-rank rows on negated severity filters (F-04)', () => {
    const raw = new Database(':memory:')
    raw.exec('CREATE TABLE t (id INTEGER, clinvar TEXT, clinvar_rank INTEGER)')
    raw.exec(
      "INSERT INTO t VALUES (1, 'Pathogenic', 15), (2, 'Benign', 1), (3, 'Pathogenic,_low_penetrance', NULL), (4, NULL, NULL)"
    )
    const params: string[] = []
    const clause = severityFilterSql(
      'clinvar',
      ['Benign'],
      {
        column: 'clinvar',
        rank: 'clinvar_rank',
        bind: (v) => {
          params.push(v)
          return '?'
        }
      },
      true
    )
    const rows = raw.prepare(`SELECT id FROM t WHERE ${clause} ORDER BY id`).all(...params) as {
      id: number
    }[]
    expect(rows.map((r) => r.id)).toEqual([1, 3])
    raw.close()
  })

  it('escapes LIKE wildcards in gene_symbol filters and rewrites ABS(v.sv_length) LIKE for Postgres (F-12a, F-36a)', () => {
    const caseId = svc.cases.createCase('case-like', '/tmp/l.vcf', 100)
    svc.variants.insertVariantsBatch(caseId, [
      { chr: 'chr1', pos: 100, ref: 'A', alt: 'G', gene_symbol: 'BRCA1' },
      { chr: 'chr1', pos: 200, ref: 'A', alt: 'G', gene_symbol: 'BR_A1' }
    ])
    const res = svc.variants.getVariants({ case_id: caseId, gene_symbol: 'BR_A1' }, 50)
    expect(res.data.map((r) => r.gene_symbol)).toEqual(['BR_A1'])
    expect(svc.variants.getGeneSymbols(caseId, 'BR_A')).toEqual(['BR_A1'])

    const base = buildBaseWhere(
      { column_filters: { sv_length: { operator: 'like', value: '500' } } },
      { baseAlias: 'v', scope: 'cohort-burden', dialect: 'postgres' }
    )
    expect(base.sql).not.toContain('COLLATE NOCASE')
    expect(base.sql).toContain("ILIKE ? ESCAPE '\\'")

    const rewritten = toPostgresFragment(
      "ABS(v.sv_length) LIKE ? ESCAPE '\\' COLLATE NOCASE",
      2,
      '"public"'
    )
    expect(rewritten.sql).toBe("ABS(v.sv_length)::text ILIKE $2 ESCAPE '\\'")
  })

  it('scopes Postgres carrierTotalsSql cache per pool, not globally by schema (F-12b)', async () => {
    const makePool = (total: number) => ({
      query: async (sql: string) => {
        if (sql.includes('cohort_summary_state')) return { rows: [{ version: '1|1|1' }] }
        return { rows: [{ build: 'GRCh38', vclass: 'snv', total }] }
      }
    })
    const poolA = makePool(10)
    const poolB = makePool(99)
    const sqlA = await carrierTotalsSql(poolA as never, 'public')
    const sqlB = await carrierTotalsSql(poolB as never, 'public')
    expect(sqlA).toContain('10')
    expect(sqlB).toContain('99')
    expect(sqlA).not.toBe(sqlB)
  })
})
