import { randomBytes } from 'node:crypto'

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import {
  emitCaseSearchTermSql,
  searchIndexPays
} from '../../../src/main/storage/postgres/postgres-case-search-sql'
import { PostgresVariantReadRepository } from '../../../src/main/storage/postgres/PostgresVariantReadRepository'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

function emit(term: string): { sql: string; params: unknown[] } {
  const params: unknown[] = []
  const sql = emitCaseSearchTermSql(term, '"s"', '$1', (value) => `$${params.push(value)}`)
  return { sql, params }
}

describe('case search term SQL', () => {
  it('binds the words as a phrase whose last word is a prefix', () => {
    const [start, between] = ['(^|[^[:alnum:]])', '[^[:alnum:]\n]+']
    expect(emit('BRCA1').params).toEqual([`${start}BRCA1`, '%brca1%', '%\nbrca1%'])
    expect(emit('HLA-A').params).toEqual([`${start}HLA${between}A`, '%hla%a%', '%\nhla-a%'])
    expect(emit('missense variant').params).toEqual([
      `${start}missense${between}variant`,
      '%missense%variant%',
      '%\nmissense\\_variant%'
    ])
  })

  it('leaves words with other letters to the regular expression', () => {
    expect(emit('Müller zelle').params.slice(1)).toEqual(['%zelle%'])
    expect(emit('Ж').params).toHaveLength(1)
  })

  it.each(['*', '( )', '-', '§'])('matches nothing for %s', (term) => {
    expect(emit(term)).toEqual({ sql: 'FALSE', params: [] })
  })

  it('takes the characters of a pattern as punctuation', () => {
    expect(emit("a'b\\c.*").params[0]).toBe('(^|[^[:alnum:]])a[^[:alnum:]\n]+b[^[:alnum:]\n]+c')
  })

  it('leaves the search index alone unless told that it pays', () => {
    expect(emit('BRCA1').sql).not.toContain('search_document')
  })
})

describe.skipIf(!RUN)('case search index use on a real PostgreSQL', () => {
  const schema = `varlens_test_case_search_${Date.now()}_${randomBytes(4).toString('hex')}`
  const pool = new Pool({ connectionString: PG_URL, max: 2 })
  let large: number
  let small: number

  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    const addCase = async (name: string, rows: number): Promise<number> => {
      const { rows: created } = await pool.query<{ id: string }>(
        `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build, variant_count)
         VALUES ($1, '/x', 0, 0, 'GRCh38', $2) RETURNING id`,
        [name, rows]
      )
      await pool.query(
        `INSERT INTO "${schema}".variants (case_id, chr, pos, ref, alt, variant_type, gene_symbol)
         SELECT $1, '1', i, 'A', 'G', 'snv',
                CASE WHEN i <= 5 THEN 'HLA-A' ELSE 'LINC' || (i % 900) END
         FROM generate_series(1, $2::int) i`,
        [created[0].id, rows]
      )
      return Number(created[0].id)
    }
    large = await addCase('large', 25_000)
    small = await addCase('small', 100)
    await pool.query(
      `INSERT INTO "${schema}".cohort_gene_summary
         (gene_symbol, variant_count, unique_variant_count, affected_case_count)
       SELECT gene_symbol, COUNT(*), COUNT(*), 1 FROM "${schema}".variants GROUP BY 1`
    )
    await pool.query(`ANALYZE "${schema}".variants_all`)
  }, 120_000)

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await pool.end()
  }, 60_000)

  it.each([
    ['HLA-A', true],
    ['LINC', false], // every row of every case starts with it
    ['LINC1 missense', false],
    ['missense', false], // no gene: unknown breadth
    ['a_b%', false],
    ['', false]
  ])('decides for %s from the gene summary', async (term, pays) => {
    expect(await searchIndexPays(pool, `"${schema}"`, large, term)).toBe(pays)
  })

  it('leaves a small case to a single pass', async () => {
    expect(await searchIndexPays(pool, `"${schema}"`, small, 'HLA-A')).toBe(false)
  })

  it('answers a selective term from the search index', async () => {
    const plan = async (useIndex: boolean): Promise<string> => {
      const params: unknown[] = [large]
      const sql = emitCaseSearchTermSql(
        'HLA-A',
        `"${schema}"`,
        '$1',
        (value) => `$${params.push(value)}`,
        useIndex
      )
      const { rows } = await pool.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT 1 FROM "${schema}".variants v WHERE v.case_id = $1 AND ${sql}`,
        params
      )
      return rows.map((row) => row['QUERY PLAN']).join('\n')
    }
    expect(await plan(true)).toMatch(/Bitmap Index Scan on \S*search\S*/)
    expect(await plan(false)).not.toMatch(/Bitmap Index Scan on \S*search\S*/)
  })

  it('finds a word that lies beyond the indexed part of a text', async () => {
    const { rows: created } = await pool.query<{ id: string }>(
      `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build)
       VALUES ('long texts', '/x', 0, 0, 'GRCh38') RETURNING id`
    )
    const genes = (from: number): string =>
      Array.from({ length: 20_000 }, (_, i) => `GLONG${from + i}`).join('&')
    await pool.query(
      `INSERT INTO "${schema}".variants (case_id, chr, pos, ref, alt, variant_type, gene_symbol, func)
       VALUES ($1, '2', 1, 'A', 'G', 'cnv', $2, 'transcript_ablation'),
              ($1, '2', 2, 'A', 'G', 'cnv', $3, 'late_term')`,
      [created[0].id, genes(0), genes(20_000)]
    )
    const found = async (term: string, useIndex: boolean): Promise<number[]> => {
      const params: unknown[] = [created[0].id]
      const sql = emitCaseSearchTermSql(
        term,
        `"${schema}"`,
        '$1',
        (value) => `$${params.push(value)}`,
        useIndex
      )
      const { rows } = await pool.query<{ pos: string }>(
        `SELECT pos FROM "${schema}".variants v WHERE case_id = $1 AND ${sql} ORDER BY pos`,
        params
      )
      return rows.map(({ pos }) => Number(pos))
    }
    for (const useIndex of [true, false]) {
      expect(await found('GLONG0', useIndex)).toEqual([1])
      expect(await found('GLONG19999', useIndex)).toEqual([1])
      expect(await found('GLONG39999', useIndex)).toEqual([2])
      expect(await found('late_term', useIndex)).toEqual([2])
    }
  })

  it('finds the same rows either way', async () => {
    const repository = new PostgresVariantReadRepository(pool, schema)
    for (const caseId of [large, small]) {
      const page = await repository.queryVariants({ case_id: caseId, search_query: 'HLA-A' }, 50)
      expect(page.total_count).toBe(5)
    }
  })
})
