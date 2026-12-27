import { randomBytes } from 'node:crypto'

import { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'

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
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { chrRankSql } from '../../../src/shared/sql/chromosome-order'

import {
  buildPostgresVariantQueryParts,
  PostgresVariantReadRepository
} from '../../../src/main/storage/postgres/PostgresVariantReadRepository'

interface QuerySpec {
  text: string
  values: unknown[]
}

/** Answers a statement with the rows of the first fragment it contains, else with none. */
function poolAnswering(answers: Array<[string, unknown[]]>) {
  const query = vi.fn(async (query: string | QuerySpec) => {
    const text = typeof query === 'string' ? query : query.text
    return { rows: answers.find(([fragment]) => text.includes(fragment))?.[1] ?? [] }
  })
  const specs = (): QuerySpec[] =>
    query.mock.calls.map(([spec]) => spec).filter((spec) => typeof spec !== 'string')
  return { query, specs }
}

describe('PostgresVariantReadRepository', () => {
  it('returns variant type counts with bigint strings normalized', async () => {
    const pool = {
      query: vi
        .fn()
        .mockResolvedValue({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            { variant_type: 'snv', count: '2' },
            { variant_type: 'sv', count: '1' }
          ]
        })
    }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(repository.getVariantTypeCounts(1)).resolves.toStrictEqual({ snv: 2, sv: 1 })
    expect(pool.query).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringMatching(/\bvariants\b/), values: [1] })
    )
  })

  it('returns distinct variant types for a case scope', async () => {
    const pool = {
      query: vi
        .fn()
        .mockResolvedValue({ rows: [] }) // the page's tag lookup (#125)
        .mockResolvedValueOnce({ rows: [{ variant_type: 'snv' }, { variant_type: 'str' }] })
    }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(repository.getVariantTypesPresent({ caseId: 1 })).resolves.toStrictEqual([
      'snv',
      'str'
    ])
    expect(pool.query).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('case_id = $1'), values: [1] })
    )
  })

  it('returns gene symbols by prefix case-insensitively', async () => {
    const pool = {
      query: vi
        .fn()
        .mockResolvedValue({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ gene_symbol: 'BRCA1' }] })
    }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(repository.getGeneSymbols(1, 'br', 20)).resolves.toStrictEqual(['BRCA1'])
    expect(pool.query).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('ILIKE'), values: [1, 'br%', 20] })
    )
  })

  it('searches the full search document instead of narrowing to gene_symbol', async () => {
    const pool = poolAnswering([
      [
        ' OFFSET $',
        [
          {
            id: '1',
            case_id: '1',
            chr: '1',
            pos: '1000',
            ref: 'A',
            alt: 'G',
            gene_symbol: 'GENE1',
            consequence: 'stop_gained',
            internal_af: null
          }
        ]
      ]
    ])
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(repository.searchVariants(1, 'stop', 20)).resolves.toMatchObject([
      { id: 1, case_id: 1, consequence: 'stop_gained' }
    ])

    const spec = pool.specs().find(({ text }) => text.includes(' OFFSET $')) as QuerySpec
    // The columns themselves: the search document also holds the HGVS texts.
    expect(spec.text).toContain("COALESCE(v.func, '')")
    expect(spec.text).not.toContain('search_document @@')
    expect(spec.values).toEqual([1, '(^|[^[:alnum:]])stop', '%stop%', '%\nstop%', 20, 0])
  })

  it.each([
    ['tag_ids', { tag_ids: [1] }, 'variant_tags'],
    ['starred_only', { starred_only: true }, 'case_variant_annotations'],
    ['has_comment', { has_comment: true }, 'per_case_comment'],
    ['acmg_classifications', { acmg_classifications: ['Pathogenic'] }, 'acmg_classification'],
    [
      'annotation_scope all',
      { starred_only: true, annotation_scope: 'all' },
      'variant_annotations'
    ],
    [
      'panel_intervals',
      { panel_intervals: [{ chr: '1', start: 100, end: 200 }] },
      'COALESCE(v.end_pos, v.pos)'
    ],
    ['inheritance_modes', { inheritance_modes: ['heterozygous'] }, 'gt_num'],
    [
      'analysis_group_id',
      { inheritance_modes: ['de_novo'], analysis_group_id: 7 },
      'analysis_group_members'
    ],
    ['consider_phasing', { consider_phasing: true }, 'variants']
  ])('supports postgres variant filter %s', async (_name, filter, expectedSql) => {
    const pool = {
      query: vi
        .fn()
        .mockResolvedValue({ rows: [] }) // the page's tag lookup (#125)
        .mockResolvedValueOnce({ rows: [{ count: '0' }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ count: '0' }] })
    }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(
      repository.queryVariants({ case_id: 1, ...filter }, 25, 0, undefined, false, false)
    ).resolves.toMatchObject({ data: [] })
    expect(
      pool.query.mock.calls
        .map(([arg]) => (typeof arg === 'string' ? arg : ((arg as { text: string }).text ?? '')))
        .join('\n')
    ).toContain(expectedSql)
  })

  it('queries variants with supported filters, sorting, counts, and unfiltered count', async () => {
    const pool = poolAnswering([
      ['COUNT(*)::int AS count,', [{ count: '2', ids: ['1', '2'] }]],
      ['NULLIF((SELECT variant_count', [{ count: '5' }]],
      [
        ' OFFSET $',
        [
          {
            id: '1',
            case_id: '1',
            chr: '1',
            pos: '1000',
            ref: 'A',
            alt: 'G',
            gene_symbol: 'BRCA1',
            variant_type: 'snv',
            internal_af: 0.5
          }
        ]
      ]
    ])
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(
      repository.queryVariants(
        {
          case_id: 1,
          variant_type: 'snv',
          gene_symbol: 'BRC',
          consequences: ['HIGH'],
          funcs: ['missense_variant'],
          clinvars: ['Pathogenic'],
          gnomad_af_max: 0.01,
          cadd_min: 20,
          max_internal_af: 0.6,
          search_query: 'BRCA1',
          column_filters: {
            consequence: { operator: 'in', value: ['HIGH'] },
            gene_symbol: { operator: 'like', value: 'BRC' }
          }
        },
        25,
        0,
        [{ key: 'pos', order: 'asc' }],
        false,
        true
      )
    ).resolves.toStrictEqual({
      data: [
        expect.objectContaining({
          id: 1,
          case_id: 1,
          pos: 1000,
          gene_symbol: 'BRCA1',
          variant_type: 'snv',
          internal_af: 0.5
        })
      ],
      total_count: 2,
      unfiltered_count: 5
    })

    const data = pool.specs().filter(({ text }) => text.includes(' OFFSET $'))
    // Fewer rows than a page: by the ids that the count has listed.
    const { text: dataSql, values } = data[data.length - 1]
    expect(dataSql).toContain('v.id = ANY($')
    expect(values[values.length - 1]).toEqual(['1', '2'])
    // Carrier frequency: the cohort summary's carriers over the case build's
    // cases holding a call of the row's class — the cohort view's number.
    expect(dataSql).toContain('FROM "public"."cohort_variant_summary" s')
    expect(dataSql).toContain('(SELECT genome_build FROM "public"."cases" WHERE id = $1)')
    expect(dataSql).not.toContain('variant_frequency')
    expect(dataSql).toContain('"public"."variant_sv"')
    expect(dataSql).toContain('"public"."variant_str"')
    expect(dataSql).toContain('COLLATE "C") LIKE')
    expect(dataSql).toContain('v.consequence IN')
    expect(dataSql).toContain('v.gene_symbol ILIKE')
    expect(dataSql).toContain("variant_type IN ('snv', 'indel')")
  })

  it('matches c. and p. search tokens on cdna and aa_change like SQLite', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await repository.searchVariants(1, 'c.5266dupC', 20)

    const { text, values } = pool.query.mock.calls[0][0] as { text: string; values: unknown[] }
    expect(text).toMatch(
      /\(v\.cdna ILIKE (\$\d+) ESCAPE '\\' OR v\.aa_change ILIKE \1 ESCAPE '\\'\)/
    )
    expect(text).not.toContain('search_document @@')
    expect(values).toContain('%c.5266dupC%')
  })

  it('adds STR extension projections for str variant queries', async () => {
    const pool = {
      query: vi
        .fn()
        .mockResolvedValue({ rows: [] }) // the page's tag lookup (#125)
        .mockResolvedValueOnce({ rows: [{ count: '1' }] })
        .mockResolvedValueOnce({
          rows: [
            {
              id: '5',
              case_id: '1',
              chr: '4',
              pos: '4000',
              ref: 'CAG',
              alt: '<STR>',
              variant_type: 'str',
              _str_repeat_id: 'HTT'
            }
          ]
        })
    }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await repository.queryVariants(
      { case_id: 1, variant_type: 'str' },
      25,
      0,
      undefined,
      false,
      false
    )

    const strDataSql = (pool.query.mock.calls[1][0] as { text: string }).text
    expect(strDataSql).toContain('variant_str')
    expect(strDataSql).toContain('_str_repeat_id')
  })

  it('normalizes numeric extension projection aliases returned as strings', async () => {
    const pool = {
      query: vi
        .fn()
        .mockResolvedValue({ rows: [] }) // the page's tag lookup (#125)
        .mockResolvedValueOnce({ rows: [{ count: '1' }] })
        .mockResolvedValueOnce({
          rows: [
            {
              id: '3',
              case_id: '1',
              chr: '2',
              pos: '2000',
              ref: 'N',
              alt: '<DEL>',
              variant_type: 'sv',
              _sv_support: '12',
              _sv_dr: '8',
              _sv_dv: '4',
              _sv_is_precise: '1'
            }
          ]
        })
    }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(
      repository.queryVariants({ case_id: 1, variant_type: 'sv' }, 25, 0, undefined, false, false)
    ).resolves.toMatchObject({
      data: [
        expect.objectContaining({
          _sv_support: 12,
          _sv_dr: 8,
          _sv_dv: 4,
          _sv_is_precise: 1
        })
      ]
    })
  })

  it('supports extension column filters with the required extension join', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await repository.queryVariants(
      { case_id: 1, column_filters: { 'sv.support': { operator: '>', value: 1 } } },
      25,
      0,
      undefined,
      false,
      false
    )

    const sql = (pool.query.mock.calls[0][0] as { text: string }).text
    expect(sql).toContain('"variant_sv" sv')
    expect(sql).toContain('sv.support >')
    expect(sql).not.toContain('sv.support IS NULL')
  })

  it('normalizes sort.order to a literal ASC/DESC even when it bypasses the SortItem enum (S7)', () => {
    // SortItem.order is typed 'asc' | 'desc', but that type only guards
    // callers going through the shared IPC contract. This SQL sink must not
    // rely solely on that upstream enum — it must normalize the value itself.
    const untypedOrder = 'asc; DROP TABLE cases; --' as unknown as 'asc' | 'desc'

    const { orderBySql } = buildPostgresVariantQueryParts({ case_id: 1 }, '"public"', [
      { key: 'pos', order: untypedOrder }
    ])

    expect(orderBySql).toMatch(/ORDER BY v\.pos (ASC|DESC) NULLS LAST/)
    expect(orderBySql).not.toContain('DROP TABLE')
  })

  it('defaults to natural chromosome-then-position ordering when no sort is given (cohort/SQLite parity)', () => {
    const { orderBySql } = buildPostgresVariantQueryParts({ case_id: 1 }, '"public"', [])
    expect(orderBySql).toBe(
      `ORDER BY ${chrRankSql('v.chr')} ASC, v.chr COLLATE "C" ASC, v.pos ASC, v.id ASC`
    )
  })

  it('rejects unsupported postgres column filter keys instead of ignoring them', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) }
    const repository = new PostgresVariantReadRepository(pool as never, 'public')

    await expect(
      repository.queryVariants(
        { case_id: 1, column_filters: { 'sv.does_not_exist': { operator: '>', value: 1 } } },
        25,
        0,
        undefined,
        false,
        false
      )
    ).rejects.toThrow('Unsupported PostgreSQL column filter(s): sv.does_not_exist')
    expect(pool.query).not.toHaveBeenCalled()
  })
})

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

describe.skipIf(!RUN)('HGVS search against a real Postgres', () => {
  it('takes _, % and \\ in a c./p. token literally', async () => {
    const schema = `varlens_test_hgvs_search_${Date.now()}_${randomBytes(4).toString('hex')}`
    const pool = new Pool({ connectionString: PG_URL, max: 2 })
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`)
      await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
      const created = await pool.query<{ id: number }>(
        `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build)
           VALUES ('hgvs', '/tmp/hgvs.json', 0, 0, 'GRCh38') RETURNING id`
      )
      const caseId = created.rows[0].id
      await pool.query(
        `INSERT INTO "${schema}".variants (case_id, chr, pos, ref, alt, variant_type, cdna)
           SELECT $1, '1', n, 'A', 'T', 'snv', c
           FROM unnest($2::text[]) WITH ORDINALITY AS t(c, n)`,
        [caseId, ['c.1_2del', 'c.112del', 'c.1%2del', 'c.1\\2del']]
      )
      const repository = new PostgresVariantReadRepository(pool, schema)
      const found = async (query: string): Promise<(string | null)[]> =>
        (await repository.searchVariants(caseId, query, 20)).map((variant) => variant.cdna).sort()

      expect(await found('c.1_2del')).toEqual(['c.1_2del'])
      expect(await found('c.1%2del')).toEqual(['c.1%2del'])
      expect(await found('c.1\\2del')).toEqual(['c.1\\2del'])
      expect(await found('c.1')).toHaveLength(4)
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await pool.end()
    }
  }, 60_000)
})
