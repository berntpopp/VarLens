import { describe, it, expect, vi } from 'vitest'
import {
  PostgresAssociationDataBuilder,
  toPostgresFragment
} from '../../src/main/storage/postgres/PostgresAssociationDataBuilder'
import { buildSummaryQueryParts } from '../../src/main/storage/postgres/postgres-cohort-summary-query'
import {
  buildPostgresVariantQueryParts,
  PostgresVariantReadRepository
} from '../../src/main/storage/postgres/PostgresVariantReadRepository'
import { PostgresJsonImportRepository } from '../../src/main/storage/postgres/PostgresJsonImportRepository'
import { buildColumnMetaJoins } from '../../src/main/storage/postgres/postgres-variant-column-meta-live'
import { translateBareColumnFilter } from '../../src/main/database/variant-filter/column-filters'
import {
  classifySearchAst,
  composeSearchClauses
} from '../../src/main/database/search/search-clause-emitter'
import {
  encodeInteger,
  EncoderInvalidValueError
} from '../../src/main/storage/postgres/copy-text-encoder'
import { PostgresMigrationRunner } from '../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { resolveSortColumn } from '../../src/main/database/variant-filter/sortable-columns'

describe('Domain 4 storage & SQL regression suite', () => {
  it('Finding 32: toPostgresFragment rewrites ESCAPE backslash COLLATE NOCASE and casts LHS to text', () => {
    const res = toPostgresFragment(
      "v.gene_symbol LIKE ? ESCAPE '\\' COLLATE NOCASE AND (sv.sv_is_precise IS NULL OR sv.sv_is_precise = '')",
      2,
      '"public"'
    )
    expect(res.sql).not.toContain('COLLATE NOCASE')
    expect(res.sql).toContain("v.gene_symbol::text ILIKE $2 ESCAPE '\\'")
    expect(res.sql).toContain("sv.sv_is_precise::text = ''")
    expect(res.next).toBe(3)
  })

  it('Finding 33 & 36c: Postgres variant query sorts by extension columns & filter and narrows single-extension filters', () => {
    const parts = buildPostgresVariantQueryParts(
      {
        case_id: 1,
        column_filters: { 'sv.support': { operator: '>=', value: 5 } }
      },
      '"public"',
      [{ key: 'sv.vaf', order: 'desc' }]
    )
    expect(parts.fromAndWhereSql).toContain('"variant_sv" sv')
    expect(parts.fromAndWhereSql).toContain('v.variant_type = $')
    expect(parts.params).toContain('sv')
    expect(parts.orderBySql).toContain('sv.vaf DESC')

    const filterSort = buildPostgresVariantQueryParts({ case_id: 1 }, '"public"', [
      { key: 'filter', order: 'asc' }
    ])
    expect(filterSort.orderBySql).toContain('v.filter COLLATE "C" ASC')
    expect(resolveSortColumn('filter')).toEqual({ sql: 'variants.filter', isExtension: false })
  })

  it('Finding 34: Postgres LIKE casts integer categorical columns and columnMeta joins case_phenotype_scores', () => {
    const params: unknown[] = []
    const sql = translateBareColumnFilter(
      'sv.sv_is_precise',
      { operator: 'like', value: '1' },
      {
        dialect: 'postgres',
        numericColumn: false,
        bind: (v) => {
          params.push(v)
          return `$${params.length}`
        }
      }
    )
    expect(sql).toBe("sv.sv_is_precise::text ILIKE $1 ESCAPE '\\'")
    expect(buildColumnMetaJoins('"public"', 'phenotype_score')).toContain(
      '"case_phenotype_scores" ps'
    )
  })

  it('Finding 36b: SQLite search classifies coordinates instead of routing to FTS', () => {
    const clause = classifySearchAst({ type: 'term', value: 'chr1:12345' })
    expect(clause).toEqual({ type: 'coord', chr: '1', pos: 12345 })
    const composed = composeSearchClauses(clause, { baseFts: 'variants_fts', extensionFts: [] })
    expect(composed.sql).toContain('chr IN')
    expect(composed.sql).toContain('pos = ?')
    expect(composed.params).toContain(12345)
  })

  it('Finding 38: encodeInteger maps missing values to \\N and rejects COPY delimiters/objects', () => {
    expect(encodeInteger(42)).toBe('42')
    expect(encodeInteger('-100')).toBe('-100')
    expect(encodeInteger(' 42 ')).toBe('42')
    expect(encodeInteger('')).toBe('\\N')
    expect(encodeInteger('   ')).toBe('\\N')
    expect(encodeInteger('.')).toBe('\\N')
    expect(encodeInteger(' . ')).toBe('\\N')
    expect(() => encodeInteger('123\tINJECTED')).toThrow(EncoderInvalidValueError)
    expect(() => encodeInteger('123\n456')).toThrow(EncoderInvalidValueError)
    expect(() => encodeInteger({ bad: 1 })).toThrow(EncoderInvalidValueError)
  })

  it('Finding 39: PostgresMigrationRunner destroys broken pool client when ROLLBACK fails', async () => {
    const release = vi.fn()
    const query = vi.fn(async (sql: string) => {
      if (sql === 'BEGIN') return { rows: [] }
      if (sql === 'ROLLBACK') throw new Error('connection dead')
      if (sql.includes('CREATE SCHEMA')) throw new Error('migration boom')
      return { rows: [{ lock_timeout: '0' }] }
    })
    const runner = new PostgresMigrationRunner(
      { connect: async () => ({ query, release }) as never },
      'public',
      []
    )
    await expect(runner.migrate()).rejects.toThrow('migration boom')
    expect(release).toHaveBeenCalledWith(true)
  })

  it('Finding 35: PostgresJsonImportRepository batches extension rows without invalid WITH ORDINALITY syntax', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = []
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params })
        if (sql.includes('RETURNING id')) {
          return { rows: [{ id: 101 }, { id: 102 }] }
        }
        return { rows: [] }
      })
    }
    const repo = new PostgresJsonImportRepository({} as never, 'public') as unknown as {
      insertVariantBatch(
        c: typeof client,
        caseId: number,
        rows: Array<Record<string, unknown>>
      ): Promise<number>
    }
    const inserted = await repo.insertVariantBatch(client, 1, [
      {
        chr: 'chr1',
        pos: 100,
        ref: 'A',
        alt: 'G',
        _transcripts: [{ transcript_id: 'ENST1', is_selected: 1 }]
      },
      {
        chr: 'chr1',
        pos: 200,
        ref: 'C',
        alt: 'T',
        _sv: { sv_is_precise: 1, support: 10 }
      }
    ])
    expect(inserted).toBe(2)
    const returningQuery = queries.find((q) => q.sql.includes('RETURNING id'))
    expect(returningQuery).toBeDefined()
    expect(returningQuery!.sql).not.toContain('WITH ORDINALITY')
    expect(returningQuery!.sql).toContain('ORDER BY v."_ord"')
    const parsedPayload = JSON.parse(String(returningQuery!.params[0])) as Array<{ _ord: number }>
    expect(parsedPayload.map((r) => r._ord)).toEqual([0, 1])
  })

  it('Finding 34 (single-case): PostgresVariantReadRepository.getColumnMeta({ caseId }, phenotype_score) queries live case_phenotype_scores', async () => {
    const query = vi.fn(async () => ({
      rows: [{ distinct_count: 3, min: 0.25, max: 0.95 }]
    }))
    const repo = new PostgresVariantReadRepository({ query } as never, 'public')
    const meta = await repo.getColumnMeta({ caseId: 7 }, 'phenotype_score')
    expect(meta).toEqual({
      key: 'phenotype_score',
      dataType: 'numeric',
      distinctCount: 3,
      min: 0.25,
      max: 0.95
    })
    const firstArg = query.mock.calls[0]?.[0] as { text?: string } | string
    const sqlText = typeof firstArg === 'string' ? firstArg : (firstArg.text ?? '')
    expect(sqlText).toContain('"case_phenotype_scores" ps')
    expect(sqlText).not.toContain('cohort_column_meta')
  })

  it('Finding 32 (streaming): PostgresAssociationDataBuilder streams variant rows via pool.connect and groups per gene', async () => {
    const streamedRows = [
      {
        gene_symbol: 'BRCA1',
        case_id: 1,
        variant_key: '17:100:A:G',
        gt_num: '0/1',
        dosage: 1,
        gnomad_af: 0.001,
        cadd: 25
      },
      {
        gene_symbol: 'TP53',
        case_id: 2,
        variant_key: '17:200:C:T',
        gt_num: '1/1',
        dosage: 2,
        gnomad_af: 0.002,
        cadd: 30
      }
    ]
    const release = vi.fn()
    const clientQuery = vi.fn((arg: unknown) => {
      if (typeof arg === 'string') return Promise.resolve({ rows: [] })
      // QueryStream instance — return an async iterable over streamedRows
      return {
        async *[Symbol.asyncIterator]() {
          for (const row of streamedRows) yield row
        }
      }
    })
    const connect = vi.fn(async () => ({
      query: clientQuery,
      release,
      on: vi.fn(),
      off: vi.fn(),
      connectionParameters: { query_timeout: 30_000 }
    }))
    const poolQuery = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT genome_build'))
        return { rows: [{ genome_build: 'GRCh38' }] }
      if (sql.includes('SELECT COUNT(*)')) return { rows: [{ count: '1' }] }
      throw new Error(`Unexpected unstreamed query: ${sql}`)
    })

    const builder = new PostgresAssociationDataBuilder(
      { query: poolQuery, connect } as never,
      'public'
    )
    const result = await builder.build([1], [2], {}, [])
    expect(connect).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
    expect(result.non_autosomal_variants).toBe(1)
    expect(result.genes.map((g) => g.gene_symbol)).toEqual(['BRCA1', 'TP53'])
    expect(result.genes[0].groupA_carrier_count).toBe(1)
    expect(result.genes[1].groupB_carrier_count).toBe(1)
  })

  it('Finding 36a: Postgres cohort summary gene_symbol filter uses escaped case-insensitive ILIKE', () => {
    const res = buildSummaryQueryParts({ gene_symbol: 'brc_1%' }, 10)
    expect(res.parts.whereParts).toContain("cvs.gene_symbol ILIKE $1 ESCAPE '\\'")
    expect(res.parts.values).toEqual(['%brc\\_1\\%%'])
  })
})
