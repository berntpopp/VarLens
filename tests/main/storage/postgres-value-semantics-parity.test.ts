/**
 * Values that PostgreSQL compared, sorted or counted differently from SQLite:
 * multi-term consequences, fractional and out-of-range numbers on integer
 * columns, text under a language collation, and the overview's annotation
 * figures. Every expectation is explicit and holds for both backends.
 *
 * Gated by VARLENS_RUN_POSTGRES_E2E=1. Requires a reachable VARLENS_PG_URL.
 */
import { randomBytes } from 'node:crypto'

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresAnnotationsRepository } from '../../../src/main/storage/postgres/PostgresAnnotationsRepository'
import { PostgresAssociationDataBuilder } from '../../../src/main/storage/postgres/PostgresAssociationDataBuilder'
import { PostgresCaseMetadataRepository } from '../../../src/main/storage/postgres/PostgresCaseMetadataRepository'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import { PostgresExportRepository } from '../../../src/main/storage/postgres/PostgresExportRepository'
import { PostgresOverviewRepository } from '../../../src/main/storage/postgres/PostgresOverviewRepository'
import { PostgresTagsRepository } from '../../../src/main/storage/postgres/PostgresTagsRepository'
import {
  buildPostgresVariantQueryParts,
  PostgresVariantReadRepository
} from '../../../src/main/storage/postgres/PostgresVariantReadRepository'
import { buildSummaryQueryParts } from '../../../src/main/storage/postgres/postgres-cohort-summary-query'
import { buildVariantOrderTerms } from '../../../src/shared/sql/chromosome-order'
import type { VariantFilter } from '../../../src/shared/types/database'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const FUNCS = [
  'missense_variant',
  'missense_variant&splice_region_variant',
  'splice_region_variant, intron_variant',
  'missense_variant_like',
  null
]
const VARIANTS = FUNCS.map((func, i) => ({
  chr: '1',
  pos: 100 + i,
  ref: 'A',
  alt: 'G',
  gene_symbol: ['BRCA1', 'brca2', 'Abc', 'ZNF1', null][i],
  func,
  gt_num: '0/1',
  variant_type: 'snv'
}))

type Filter = Partial<Omit<VariantFilter, 'case_id'>>

describe.skipIf(!RUN)('value semantics: PostgreSQL equals SQLite', () => {
  const schema = `varlens_test_values_${Date.now()}_${randomBytes(4).toString('hex')}`
  let pool: Pool
  let sqlite: DatabaseService
  let sqliteCase: number
  let pgCase: number

  beforeAll(async () => {
    sqlite = new DatabaseService(':memory:')
    sqliteCase = sqlite.cases.createCase('a', '/tmp/a.vcf', 0, 'GRCh38')
    sqlite.variants.insertVariantsBatch(sqliteCase, VARIANTS.map((v) => ({ ...v })) as never)
    sqlite.cohortSummary.rebuild()

    pool = new Pool({ connectionString: PG_URL, max: 3 })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build, variant_count)
       VALUES ('a', '/tmp/a.vcf', 0, 0, 'GRCh38', $1) RETURNING id`,
      [VARIANTS.length]
    )
    pgCase = Number(rows[0].id)
    for (const v of VARIANTS) {
      await pool.query(
        `INSERT INTO "${schema}".variants
           (case_id, chr, pos, ref, alt, gene_symbol, func, gt_num, variant_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [pgCase, v.chr, v.pos, v.ref, v.alt, v.gene_symbol, v.func, v.gt_num, v.variant_type]
      )
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await new PostgresCohortSummaryRepository().incrementalAdd({
        schema,
        client: client as never,
        caseId: pgCase
      })
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  }, 120_000)

  afterAll(async () => {
    sqlite?.close()
    if (!pool) return
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await pool.end()
  }, 60_000)

  /** The positions each view returns, sorted; every view must agree. */
  async function positions(filter: Filter): Promise<Record<string, number[]>> {
    const sorted = (rows: Array<{ pos: unknown }>): number[] =>
      rows.map((row) => Number(row.pos)).sort((a, b) => a - b)
    const collect = async (rows: AsyncIterable<unknown>): Promise<number[]> => {
      const all: Array<{ pos: unknown }> = []
      for await (const row of rows) all.push(row as { pos: unknown })
      return sorted(all)
    }
    const page = { limit: 100, offset: 0 }
    const pgFilter = { ...filter, case_id: pgCase }
    const reads = new PostgresVariantReadRepository(pool, schema)
    const cohort = new PostgresCohortRepository(pool, schema)
    return {
      'desktop case': sorted(
        sqlite.variants.getVariants({ ...filter, case_id: sqliteCase }, 100, 0).data
      ),
      'desktop cohort': sorted(sqlite.cohort.getCohortVariants({ ...filter, ...page }).data),
      'web case': sorted((await reads.queryVariants(pgFilter, 100, 0)).data),
      'web export': await collect(
        new PostgresExportRepository(pool, schema).streamVariantRows(pgFilter)
      ),
      'web cohort': sorted((await cohort.queryVariants({ ...filter, ...page })).data),
      'web cohort export': await collect(cohort.streamCohortRows({ ...filter, ...page }))
    }
  }

  async function expectEverywhere(filter: Filter, expected: number[]): Promise<void> {
    const found = await positions(filter)
    expect(found).toEqual(Object.fromEntries(Object.keys(found).map((view) => [view, expected])))
  }

  it.each([
    [['missense_variant'], [100, 101]],
    [['splice_region_variant'], [101, 102]],
    [['intron_variant'], [102]],
    [
      ['intron_variant', 'missense_variant'],
      [100, 101, 102]
    ],
    [['missense_variant&splice_region_variant'], [101]],
    [['variant'], []]
  ])('the consequence filter %j matches single terms', async (funcs, expected) => {
    await expectEverywhere({ funcs }, expected)
  })

  it('the consequence column filter matches single terms', async () => {
    await expectEverywhere(
      { column_filters: { func: { operator: 'in', value: ['splice_region_variant'] } } } as Filter,
      [101, 102]
    )
  })

  it('the burden matrix selects by single consequence term', async () => {
    const build = async (funcs: string[]): Promise<number> => {
      const built = await new PostgresAssociationDataBuilder(pool, schema).build(
        [pgCase],
        [],
        { funcs },
        []
      )
      return built.genes.length
    }
    expect(await build(['missense_variant'])).toBe(2)
    expect(await build(['splice_region_variant'])).toBe(2)
  })

  it.each([
    ['>', 101.5, [102, 103, 104]],
    ['<=', 101.5, [100, 101]],
    ['=', 101.5, []],
    ['<', 3_000_000_000, [100, 101, 102, 103, 104]],
    ['>', 1e20, []]
  ])('an integer column filter pos %s %d', async (operator, value, expected) => {
    await expectEverywhere({ column_filters: { pos: { operator, value } } } as Filter, expected)
  })

  it('text sorts bytewise whatever collation a column has', async () => {
    // What a database created with an en_US locale gives every column.
    await pool.query(`ALTER TABLE "${schema}".tags ALTER COLUMN name TYPE text COLLATE "en-x-icu"`)
    const names = ['alpha', 'Beta', 'Zeta', 'beta']
    for (const name of names) {
      sqlite.tags.createTag(name, '#000000')
      await pool.query(
        `INSERT INTO "${schema}".tags (name, color, created_at) VALUES ($1, '#000000', 0)`,
        [name]
      )
    }
    const listed = (rows: Array<{ name: string }>): string[] =>
      rows.map((row) => row.name).filter((name) => names.includes(name))
    const expected = listed(sqlite.tags.listTags())
    expect(
      listed((await new PostgresTagsRepository(pool, schema).listTags()) as Array<{ name: string }>)
    ).toEqual(expected)
  })

  /** The plan on tables large enough for the choice of index to matter. */
  async function plan(sql: string, values: unknown[] = []): Promise<string> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO "${schema}".variants_all (case_id, chr, pos, ref, alt, gene_symbol, variant_type)
         SELECT $1, '2', i, 'A', 'G', 'FILLER' || i, 'snv' FROM generate_series(1, 2000) i`,
        [pgCase]
      )
      await client.query(
        `INSERT INTO "${schema}".cohort_variant_summary (chr, pos, ref, alt, gene_symbol, variant_type, genome_build, carrier_count)
         SELECT '2', i, 'A', 'G', 'FILLER' || i, 'snv', 'GRCh38', 1 FROM generate_series(1, 2000) i`
      )
      await client.query(`ANALYZE "${schema}".variants_all, "${schema}".cohort_variant_summary`)
      await client.query('SET LOCAL enable_seqscan = off')
      await client.query('SET LOCAL enable_sort = off')
      const { rows } = await client.query(`EXPLAIN ${sql}`, values)
      return rows.map((row: Record<string, string>) => row['QUERY PLAN']).join('\n')
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  it.each([
    { operator: '=', value: 'brca2' },
    { operator: 'in', value: ['brca2', 'ZNF1'] }
  ])('the gene column filter ($operator) reads its index in case and cohort', async (gene) => {
    const column_filters = { gene_symbol: gene } as NonNullable<Filter['column_filters']>
    const inCase = buildPostgresVariantQueryParts(
      { case_id: pgCase, column_filters },
      `"${schema}"`
    )
    expect(await plan(`SELECT v.id ${inCase.fromAndWhereSql}`, inCase.params)).toMatch(
      /idx_variants_case_gene.*\n.*Index Cond: .*gene_symbol/
    )
    const inCohort = buildSummaryQueryParts({ column_filters }, 1, schema)
    if (inCohort.unavailable) throw new Error('not served by the summary')
    const { whereParts, values } = inCohort.parts
    expect(
      await plan(
        `SELECT cvs.chr FROM "${schema}".cohort_variant_summary cvs WHERE ${whereParts.join(' AND ')}`,
        values
      )
    ).toMatch(/idx_cvs_gene_covering.*\n.*Index Cond: .*gene_symbol/)
  })

  it('compound-het candidates find the rows of a gene by its index, and by no other', async () => {
    const parts = buildPostgresVariantQueryParts(
      { case_id: pgCase, inheritance_modes: ['candidate_compound_het'] },
      `"${schema}"`
    )
    const text = await plan(`SELECT v.id ${parts.fromAndWhereSql}`, parts.params)
    expect(text).toMatch(/idx_variants_case_gene.*\n.*Index Cond: .*gene_symbol.* = \("left"/)
    // The trigram index spans every case: each lookup would read it whole.
    expect(text).not.toContain('variants_gene_trgm')
  })

  it('the case and cohort gene sorts read their index', async () => {
    const byGene = (column: string): string =>
      buildVariantOrderTerms(
        [{ key: column, column: `${column} COLLATE "C"`, order: 'asc' }],
        '',
        'postgres'
      ).join(', ')
    expect(
      await plan(
        `SELECT id FROM "${schema}".variants_all WHERE case_id = ${pgCase}
         ORDER BY ${byGene('gene_symbol')} LIMIT 5`
      )
    ).toContain('idx_variants_case_gene')
    expect(
      await plan(
        `SELECT chr FROM "${schema}".cohort_variant_summary
         ORDER BY ${byGene('gene_symbol')} LIMIT 5`
      )
    ).toContain('idx_cvs_gene_covering')
  })

  it('the overview counts starred and ACMG-classified variants', async () => {
    const annotations = new PostgresAnnotationsRepository(pool, schema)
    const updates = [
      [100, 'GRCh38', { starred: true, acmg_classification: 'Pathogenic' }],
      // The same variant annotated under a second build is still one variant.
      [100, 'GRCh37', { starred: true, acmg_classification: 'Pathogenic' }],
      [101, 'GRCh38', { acmg_classification: 'Uncertain significance' }]
    ] as const
    for (const [pos, build, update] of updates) {
      sqlite.annotations.upsertGlobalAnnotation('1', pos, 'A', 'G', build, update as never)
      await annotations.upsertGlobalAnnotation('1', pos, 'A', 'G', build, update as never)
    }
    const { summary } = await new PostgresOverviewRepository(pool, schema).getOverview()
    const figures = { starred_variants: 1, acmg_counts: { pathogenic: 1, vus: 1, benign: 0 } }
    expect(summary).toMatchObject(figures)
    expect(sqlite.overview.getDatabaseOverview().summary).toMatchObject(figures)
    expect(await new PostgresCohortRepository(pool, schema).getSummary()).toMatchObject(figures)
  })

  it('updating a cohort group that does not exist is an error', async () => {
    await expect(
      new PostgresCaseMetadataRepository(pool, schema).updateCohortGroup(987654, { name: 'x' })
    ).rejects.toThrow(/CohortGroup/)
  })
})
