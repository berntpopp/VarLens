/**
 * A search page comes from a window of rows, from the ids of the count or from
 * the whole case (postgres-search-page.ts). Whichever step finds it, it must be
 * the page that sorting every matching row gives.
 */
import { randomBytes } from 'node:crypto'

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import { PostgresVariantReadRepository } from '../../../src/main/storage/postgres/PostgresVariantReadRepository'
import type { VariantFilter } from '../../../src/shared/types/database'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const ROWS = 25_000
const LIMIT = 50
/** The gene of the row at a position: frequent, frequent only later, spread thinly, a few at the end. */
const GENES: Record<string, (pos: number) => boolean> = {
  LATE: (pos) => pos > 6_000 && pos % 3 === 0,
  SPREAD: (pos) => pos % 400 === 1,
  FEW: (pos) => pos > ROWS - 20,
  COMMON: () => true
}
const geneAt = (pos: number): string =>
  Object.keys(GENES).find((gene) => GENES[gene](pos)) as string
const POSITIONS = Array.from({ length: ROWS }, (_, i) => i + 1)

const SEARCHES: Array<[string, (pos: number) => boolean]> = [
  ...Object.keys(GENES).map((gene): [string, (pos: number) => boolean] => [
    gene,
    (pos) => geneAt(pos) === gene
  ]),
  ['NOTHING', () => false],
  ['NOT COMMON', (pos) => geneAt(pos) !== 'COMMON'],
  ['SPREAD OR FEW', (pos) => ['SPREAD', 'FEW'].includes(geneAt(pos))]
]

describe.skipIf(!RUN)('pages of a search on a real PostgreSQL', () => {
  const schema = `varlens_test_search_page_${Date.now()}_${randomBytes(4).toString('hex')}`
  const pool = new Pool({ connectionString: PG_URL, max: 2 })
  const sent: string[] = []
  const recording = {
    query: (...args: unknown[]) => {
      const [query] = args
      sent.push(typeof query === 'string' ? query : (query as { text: string }).text)
      return (pool.query as (...a: unknown[]) => unknown).apply(pool, args)
    },
    connect: () => pool.connect()
  } as never
  let caseId: number

  /** The larger window is for cases whose stored size says that they are large. */
  const setStoredSize = (rows: number): Promise<unknown> =>
    pool.query(`UPDATE "${schema}".cases_all SET variant_count = $1`, [rows])

  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build)
       VALUES ('pages', '/x', 0, 0, 'GRCh38') RETURNING id`
    )
    caseId = Number(rows[0].id)
    await pool.query(
      `INSERT INTO "${schema}".variants (case_id, chr, pos, ref, alt, variant_type, gene_symbol, gt_num, cadd)
       SELECT $1, '1', pos, 'A', 'G', 'snv', gene, '0/1', pos % 2
         FROM unnest($2::int[], $3::text[]) AS t(pos, gene)`,
      [caseId, POSITIONS, POSITIONS.map(geneAt)]
    )
    const client = await pool.connect()
    try {
      await new PostgresCohortSummaryRepository().incrementalAdd({ schema, client, caseId })
    } finally {
      client.release()
    }
    await pool.query(`ANALYZE "${schema}".variants_all`)
    await pool.query(`ANALYZE "${schema}".cohort_variant_summary`)
  }, 120_000)

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await pool.end()
  }, 60_000)

  describe.each([
    ['a case', ROWS],
    ['a case stored as large', 1_000_000]
  ])('of %s', (_, size) => {
    beforeAll(() => setStoredSize(size))

    it.each(SEARCHES)('are the sorted matches of %s', async (search, matches) => {
      const repository = new PostgresVariantReadRepository(recording, schema)
      const read = async (
        filter: Partial<VariantFilter>,
        offset: number,
        cursor?: string,
        skipCount = false
      ) => {
        const result = await repository.queryVariants(
          { case_id: caseId, search_query: search, ...filter },
          LIMIT,
          offset,
          undefined,
          skipCount,
          false,
          { cursor }
        )
        return { ...result, positions: result.data.map(({ pos }) => pos) }
      }
      const all = POSITIONS.filter(matches)

      const first = await read({}, 0)
      expect(first.total_count).toBe(all.length)
      expect(first.positions).toEqual(all.slice(0, LIMIT))
      // As the table asks: the rows without a count, then the count without rows.
      const page = await read({}, 0, undefined, true)
      expect(page.positions).toEqual(all.slice(0, LIMIT))
      if (page.counted === true) expect(page.total_count).toBe(all.length)
      const count = await repository.queryVariants({ case_id: caseId, search_query: search }, 0)
      expect(count).toMatchObject({ data: [], total_count: all.length })

      let cursor = first.next_cursor
      for (const page of [1, 2, 3]) {
        if (cursor === undefined) break
        const next = await read({}, page * LIMIT, cursor, page > 1)
        expect(next.total_count).toBe(page > 1 ? 0 : all.length)
        expect(next.positions).toEqual(all.slice(page * LIMIT, (page + 1) * LIMIT))
        cursor = next.next_cursor
      }
      for (const offset of [120, 1_990, 7_000]) {
        expect((await read({}, offset)).positions).toEqual(all.slice(offset, offset + LIMIT))
      }

      const filtered = await read({ cadd_min: 1 }, 0)
      const odd = all.filter((pos) => pos % 2 === 1)
      expect(filtered.total_count).toBe(odd.length)
      expect(filtered.positions).toEqual(odd.slice(0, LIMIT))
    })
  })

  it('reads the first page of a frequent word without searching the whole case', async () => {
    sent.length = 0
    await new PostgresVariantReadRepository(recording, schema).queryVariants(
      { case_id: caseId, search_query: 'COMMON' },
      LIMIT,
      0,
      undefined,
      true
    )
    const searches = sent.filter((text) => text.includes('LIKE') && text.includes('OFFSET'))
    expect(searches).toHaveLength(1)
    expect(searches[0]).toContain('LIMIT 2000)')
  })

  it('reads the page of a rare word and its total in one pass over the case', async () => {
    await setStoredSize(ROWS)
    sent.length = 0
    const page = await new PostgresVariantReadRepository(recording, schema).queryVariants(
      { case_id: caseId, search_query: 'SPREAD' },
      20,
      0,
      undefined,
      true
    )
    expect(page).toMatchObject({
      counted: true,
      total_count: POSITIONS.filter((pos) => geneAt(pos) === 'SPREAD').length
    })
    expect(page.data[0]).not.toHaveProperty('_total_count')
    // The window, then the whole case.
    const searches = sent.filter((text) => text.includes('LIKE') && text.includes('OFFSET'))
    expect(searches).toHaveLength(2)
    expect(searches[1]).toContain('WITH hits AS MATERIALIZED')
  })

  it.each(SEARCHES)('are the sorted matches of %s in the cohort', async (search, matches) => {
    const repository = new PostgresCohortRepository(recording, schema)
    const read = async (offset: number, cursor?: string, count = true) => {
      const result = await repository.queryVariants({
        search_term: search,
        limit: LIMIT,
        offset,
        cursor,
        _count_needed: count
      })
      return { ...result, positions: result.data.map(({ pos }) => pos) }
    }
    const all = POSITIONS.filter(matches)

    const first = await read(0)
    expect(first.total_count).toBe(all.length)
    expect(first.positions).toEqual(all.slice(0, LIMIT))
    expect((await read(0, undefined, false)).positions).toEqual(all.slice(0, LIMIT))
    expect((await read(120)).positions).toEqual(all.slice(120, 120 + LIMIT))
    expect((await read(7_000)).positions).toEqual(all.slice(7_000, 7_000 + LIMIT))
    if (first.next_cursor !== undefined) {
      const next = await read(LIMIT, first.next_cursor, false)
      expect(next.positions).toEqual(all.slice(LIMIT, 2 * LIMIT))
    }
  })
})
