import { randomBytes } from 'node:crypto'

import { Client, Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The denominators computed in each query (no cache round trips in the mocked pool).
vi.mock('../../../src/main/storage/postgres/postgres-carrier-totals', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/main/storage/postgres/postgres-carrier-totals')
  >()),
  carrierTotalsSql: async () => undefined
}))
// Which index answers a search is probed separately (postgres-case-search.test.ts).
vi.mock('../../../src/main/storage/postgres/postgres-case-search-sql', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/main/storage/postgres/postgres-case-search-sql')
  >()),
  searchIndexPays: async () => false
}))

import { DatabaseService, type Variant } from '../../../src/main/database'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresVariantReadRepository } from '../../../src/main/storage/postgres/PostgresVariantReadRepository'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

describe('variant search parity', () => {
  let sqlite: DatabaseService

  beforeEach(() => {
    sqlite = new DatabaseService(':memory:')
  })

  afterEach(() => {
    sqlite.close()
  })

  it('matches non-gene search terms through SQLite FTS and Postgres search_document', async () => {
    const caseId = sqlite.cases.createCase('search-parity', '/fixtures/search.vcf', 1024)
    const variants: Omit<Variant, 'id' | 'case_id'>[] = [
      {
        chr: '1',
        pos: 1000,
        ref: 'A',
        alt: 'G',
        gene_symbol: 'GENE1',
        consequence: 'stop_gained',
        gnomad_af: null,
        cadd: null,
        clinvar: null
      },
      {
        chr: '1',
        pos: 2000,
        ref: 'C',
        alt: 'T',
        gene_symbol: 'STOPLIKE_GENE',
        consequence: 'missense_variant',
        gnomad_af: null,
        cadd: null,
        clinvar: null
      }
    ]
    sqlite.variants.insertVariantsBatch(caseId, variants)
    const sqliteResults = sqlite.variants.searchVariants(caseId, 'stop', 20)

    const pool = {
      // Default: the page's tag lookup (#125).
      query: vi
        .fn()
        .mockResolvedValue({ rows: [] })
        .mockResolvedValueOnce({
          rows: sqliteResults.map((variant) => ({
            ...variant,
            internal_af: null
          }))
        })
    }
    const postgres = new PostgresVariantReadRepository(pool as never, 'public')
    const postgresResults = await postgres.searchVariants(caseId, 'stop', 20)

    expect(sqliteResults.map((variant) => variant.consequence)).toContain('stop_gained')
    expect(postgresResults.map((variant) => variant.consequence)).toEqual(
      sqliteResults.map((variant) => variant.consequence)
    )
    const sql = (pool.query.mock.calls[0][0] as { text: string }).text
    expect(sql).toContain('search_document @@')
    expect(sql).not.toContain('gene_symbol ILIKE')
  })
})

/** The case-view search box (`search_query`) against both real backends. */
describe.skipIf(!RUN)('case-view search parity against a real Postgres (#503)', () => {
  const schema = `varlens_test_search_parity_${Date.now()}_${randomBytes(4).toString('hex')}`
  const variants = [
    {
      pos: 1000,
      gene_symbol: 'BRCA1',
      consequence: 'frameshift_variant',
      transcript: 'NM_007294.4',
      cdna: 'c.5266dupC',
      aa_change: 'p.Gln1756ProfsTer74'
    },
    {
      pos: 2000,
      gene_symbol: 'BRCA2',
      consequence: 'stop_gained',
      transcript: 'NM_000059.4',
      cdna: 'c.52660A>T',
      aa_change: 'p.Lys3326Ter'
    },
    // Symbols the PostgreSQL parser stores as several lexemes (or signed numbers).
    ...[
      'HLA-A',
      'HLA-DRB1',
      'H1-4',
      'H1-10',
      'NKX2-1',
      'TTN-AS1',
      'MT-CO1',
      'ANKHD1-EIF4EBP3',
      'AC004.5',
      'GÉNE1',
      'STOPLIKE_GENE'
    ].map((gene_symbol, index) => ({
      pos: 3000 + index * 10,
      gene_symbol,
      consequence: 'missense_variant',
      transcript: null,
      cdna: null,
      aa_change: null
    }))
  ]
  let sqlite: DatabaseService
  let pool: Pool
  let sqliteCase: number
  let postgresCase: number

  beforeAll(async () => {
    sqlite = new DatabaseService(':memory:')
    sqliteCase = sqlite.cases.createCase('search-parity', '/fixtures/search.vcf', 1024)
    sqlite.variants.insertVariantsBatch(
      sqliteCase,
      variants.map((variant) => ({
        chr: '17',
        ref: 'A',
        alt: 'G',
        gnomad_af: null,
        cadd: null,
        clinvar: null,
        ...variant
      }))
    )

    pool = new Pool({ connectionString: PG_URL, max: 2 })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    const created = await pool.query<{ id: number }>(
      `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build)
         VALUES ('search-parity', '/fixtures/search.vcf', 0, 0, 'GRCh38') RETURNING id`
    )
    postgresCase = created.rows[0].id
    for (const variant of variants) {
      await pool.query(
        `INSERT INTO "${schema}".variants
           (case_id, chr, pos, ref, alt, variant_type, gene_symbol, consequence, transcript,
            cdna, aa_change)
         VALUES ($1, '17', $2, 'A', 'G', 'snv', $3, $4, $5, $6, $7)`,
        [
          postgresCase,
          variant.pos,
          variant.gene_symbol,
          variant.consequence,
          variant.transcript,
          variant.cdna,
          variant.aa_change
        ]
      )
    }
  }, 60_000)

  afterAll(async () => {
    sqlite.close()
    const cleaner = new Client({ connectionString: PG_URL })
    await cleaner.connect()
    await cleaner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await cleaner.end()
    await pool.end()
  }, 60_000)

  async function postgresHits(term: string): Promise<number[]> {
    const postgres = new PostgresVariantReadRepository(pool, schema)
    const page = await postgres.queryVariants({ case_id: postgresCase, search_query: term }, 50)
    return page.data.map((variant) => variant.pos).sort()
  }

  function sqliteHits(term: string): number[] {
    return sqlite.variants
      .getVariants({ case_id: sqliteCase, search_query: term }, 50)
      .data.map((variant) => variant.pos)
      .sort()
  }

  it.each(['stop', 'BRCA1', 'c.5266dupC', 'c.5266', 'p.Gln1756', 'c.9999'])(
    'finds the same variants for %s',
    async (term) => {
      expect(await postgresHits(term)).toEqual(sqliteHits(term))
    },
    60_000
  )

  // Deleting the punctuation searched `HLA-A` as `HLAA`, and a term with no
  // letters at all matched every variant.
  it.each([
    ['HLA-A', [3000]],
    ['HLA-', [3000, 3010]],
    ['hla-dr', [3010]],
    ['H1-4', [3020]],
    ['H1-', [3020, 3030]],
    ['NKX2-1', [3040]],
    ['TTN-AS1', [3050]],
    ['MT-CO', [3060]],
    ['ANKHD1-EIF4', [3070]],
    ['AC004.5', [3080]],
    ['géne1', [3090]],
    ['STOPLIKE_GENE', [3100]],
    ['HLA-A AND missense', [3000]],
    ['HLA-A OR H1-4', [3000, 3020]],
    ['HLA AND NOT HLA-A', [3010]],
    ['"HLA-A"', [3000]],
    ['(HLA-A)', [3000]]
  ])('finds %s by the symbol as written', async (term, expected) => {
    expect(await postgresHits(term)).toEqual(expected)
    expect(sqliteHits(term)).toEqual(expected)
  })

  it.each(['*', '***', '(', '-', '!', '&', '| *', '§', "'", '\\'])(
    'finds nothing for the symbol-only term %s',
    async (term) => {
      expect(await postgresHits(term)).toEqual([])
    }
  )

  it.each([
    "BRCA1'",
    "'BRCA1",
    'BRCA1\\',
    'BRCA1:*',
    '!BRCA1',
    'BRCA1&',
    'BRCA1<->',
    "BRCA1'); --",
    'BRCA1\0'
  ])('reads operators and quotes around a word as text: %s', async (term) => {
    expect(await postgresHits(term)).toEqual([1000])
  })

  it("finds nothing for BRCA1':A, two words that no field holds in a row", async () => {
    expect(await postgresHits("BRCA1':A")).toEqual([])
    expect(sqliteHits("BRCA1':A")).toEqual([])
  })

  it('finds a versioned transcript id', async () => {
    expect(await postgresHits('NM_007294.4')).toEqual([1000])
  }, 60_000)
})
