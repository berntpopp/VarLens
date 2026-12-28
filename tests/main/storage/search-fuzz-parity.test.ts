/**
 * The search box against a plain JavaScript reading of its rules: random
 * expressions (AND, OR, NOT, groups, phrases in every kind of quotes, words
 * side by side) over random rows, in the case and the cohort view.
 *
 * The expression is made as a tree, written out as a user could type it, and
 * evaluated from the tree, so the parser under test is not used to check itself.
 *
 * SQLite always runs; PostgreSQL with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { randomBytes } from 'node:crypto'

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import { PostgresVariantReadRepository } from '../../../src/main/storage/postgres/PostgresVariantReadRepository'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'
const EXPRESSIONS = 2000

// ── Rows ──────────────────────────────────────────────────────────────────

let state = 20261223
/** mulberry32: the same rows and expressions in every run. */
function random(): number {
  state = (state + 0x6d2b79f5) | 0
  let t = Math.imul(state ^ (state >>> 15), 1 | state)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]

const VALUES = {
  gene_symbol: [
    'BRCA1',
    'BRCA2',
    'HLA-A',
    'HLA-DRB1',
    'H1-10',
    'NKX2-1',
    'AC004.5',
    'RP11-34P13.7',
    'TTN&TTN-AS1',
    'GÉNE1',
    'STOP1',
    'A/B2',
    null,
    null
  ],
  consequence: ['HIGH', 'MODERATE', 'LOW', 'MODIFIER', null],
  omim_mim_number: ['113705', '600185', null, null],
  func: [
    'missense_variant',
    'missense_variant&splice_region_variant',
    'stop_gained',
    '3_prime_UTR_variant',
    'splice_donor_variant',
    'nonsynonymous SNV',
    'exonic/splicing',
    null,
    null
  ],
  transcript: ['NM_007294.4', 'NM_000059.3', 'ENST00000357654.9', 'BRCA1-201', null, null],
  cdna: ['c.76A>T', 'c.1_2del', 'c.112del', 'c.5266dupC', null, null],
  aa_change: ['p.Val600Glu', 'p.(Lys76Ter)', 'p.Gly12=', null, null]
} as const
type Column = keyof typeof VALUES
type Row = Record<Column, string | null> & { pos: number }

const ROWS: Row[] = Array.from({ length: 80 }, (_, i) => ({
  ...(Object.fromEntries(
    Object.entries(VALUES).map(([column, values]) => [column, pick<string | null>(values)])
  ) as Record<Column, string | null>),
  pos: 100 + i
}))
const SEARCHED: Column[] = ['gene_symbol', 'consequence', 'omim_mim_number', 'func', 'transcript']

// ── Expressions and what they mean ────────────────────────────────────────

type Expression =
  | { type: 'term'; text: string }
  | { type: 'not'; of: Expression }
  /** `side by side`: words without an operator between them. */
  | { type: 'and' | 'or' | 'side by side'; parts: Expression[] }

const TERMS = [
  'BRCA1',
  'brca',
  'BRCA',
  'HLA-A',
  'hla',
  'HLA-',
  'H1-10',
  'NKX2',
  'AC004.5',
  '34P13',
  'TTN-AS1',
  // Written in capitals: LIKE on SQLite folds the case of ASCII letters only.
  'GÉNE1',
  'stop',
  'STOP1',
  'HIGH',
  'mod',
  '1137',
  '600185',
  'missense',
  'missense_variant',
  'variant',
  'splice',
  'region',
  'gained',
  '3_prime',
  'UTR',
  'splicing',
  'SNV',
  'NM_007294.4',
  'NM_007294',
  'ENST0000035',
  'A',
  'B2',
  'T',
  'c.76A>T',
  'c.1_2',
  'c.',
  'p.Val600Glu',
  'p.(Lys76Ter)',
  'chr1:105',
  '1:120',
  'AND',
  'OR',
  'NOT',
  'nothing_like_it',
  'missense variant',
  'stop gained',
  'splice region',
  'region variant',
  'variant splice',
  'nonsynonymous SNV',
  'BRCA1 missense',
  'HLA A',
  '3 prime UTR'
]

function expression(depth: number): Expression {
  const kind = depth === 0 ? 0 : random()
  if (kind < 0.35) return { type: 'term', text: pick(TERMS) }
  if (kind < 0.6) return { type: 'not', of: expression(depth - 1) }
  const type = kind < 0.75 ? 'and' : kind < 0.9 ? 'or' : 'side by side'
  const parts = Array.from({ length: 2 + Math.floor(random() * 2) }, () => expression(depth - 1))
  return { type, parts }
}

const QUOTES = ['""', '“”', '„“', '«»', '»«', "''", '‘’', '‚‘', '‹›']
/** Loosest first: what binds tighter than its surroundings needs no parentheses. */
const LEVEL = { or: 0, and: 1, not: 2, 'side by side': 3, term: 4 }

function typed(node: Expression, outer = 0): string {
  const inner = ((): string => {
    if (node.type === 'term') {
      const needsQuotes = /\s|^(AND|OR|NOT)$/.test(node.text)
      const [open, close] = pick(QUOTES)
      return needsQuotes || random() < 0.2 ? `${open}${node.text}${close}` : node.text
    }
    if (node.type === 'not') return `NOT ${typed(node.of, LEVEL.not)}`
    const parts = node.parts.map((part) => typed(part, LEVEL[node.type] + 1))
    if (node.type === 'or') return parts.join(' OR ')
    if (node.type === 'side by side') return parts.join(pick([' ', '  ']))
    // `a NOT b` needs no AND.
    return parts.reduce((left, part) =>
      part.startsWith('NOT ') && random() < 0.5 ? `${left} ${part}` : `${left} AND ${part}`
    )
  })()
  const isLoose = LEVEL[node.type] < outer
  return isLoose || random() < 0.1 ? pick([`(${inner})`, `( ${inner} )`]) : inner
}

type Matches = (row: Row, term: string) => boolean

const has = (text: string | null, part: string): boolean =>
  text !== null && text.toLowerCase().includes(part.toLowerCase())
const wordsOf = (text: string): string[] =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []

const byPosition = (row: Row, term: string): boolean | null => {
  const [, pos] = /^(?:chr)?1:(\d+)$/.exec(term) ?? []
  return pos === undefined ? null : row.pos === Number(pos)
}
const byHgvs = (row: Row, term: string): boolean | null =>
  /^[cp]\./.test(term) ? has(row.cdna, term) || has(row.aa_change, term) : null

/** Case view: the words one after the other in one column, the last one as its beginning. */
const inCase: Matches = (row, term) =>
  byPosition(row, term) ??
  byHgvs(row, term) ??
  SEARCHED.some((column) => {
    const stored = wordsOf(row[column] ?? '')
    const words = wordsOf(term)
    return stored.some((_, start) =>
      words.every((word, i) => {
        const candidate = stored[start + i] ?? ''
        return i === words.length - 1 ? candidate.startsWith(word) : candidate === word
      })
    )
  })

/** Cohort view: the text anywhere in one column; a space is any one character. */
const inCohort: Matches = (row, term) =>
  byPosition(row, term) ??
  byHgvs(row, term) ??
  SEARCHED.some((column) => {
    const text = (row[column] ?? '').toLowerCase()
    const part = term.toLowerCase()
    return Array.from({ length: text.length }, (_, start) => start).some((start) =>
      [...part].every(
        (char, i) => start + i < text.length && (char === ' ' || text[start + i] === char)
      )
    )
  })

function holds(node: Expression, row: Row, matches: Matches): boolean {
  if (node.type === 'term') return matches(row, node.text)
  if (node.type === 'not') return !holds(node.of, row, matches)
  if (node.type === 'or') return node.parts.some((part) => holds(part, row, matches))
  return node.parts.every((part) => holds(part, row, matches))
}

// ── Backends ──────────────────────────────────────────────────────────────

interface Backend {
  inCase(query: string): Promise<number[]>
  inCohort(query: string): Promise<number[]>
  close(): Promise<void>
}

const positions = (rows: ReadonlyArray<{ pos: number }>): number[] =>
  rows.map(({ pos }) => Number(pos)).sort((a, b) => a - b)
const cohortQuery = (search_term: string) => ({ search_term, limit: 1000, offset: 0 })

async function startSqlite(): Promise<Backend> {
  const db = new DatabaseService(':memory:')
  const caseId = db.cases.createCase('fuzz', '/fuzz.vcf', 1)
  db.variants.insertVariantsBatch(
    caseId,
    ROWS.map((row) => ({
      chr: 'chr1',
      ref: 'A',
      alt: 'G',
      gt_num: '0/1',
      gnomad_af: null,
      cadd: null,
      clinvar: null,
      ...row
    })) as never
  )
  db.cohortSummary.rebuild()
  return {
    inCase: async (query) =>
      positions(
        db.variants.getVariants({ case_id: caseId, search_query: query }, 1000, 0, undefined, true)
          .data
      ),
    inCohort: async (query) => positions(db.cohort.getCohortVariants(cohortQuery(query)).data),
    close: async () => db.close()
  }
}

async function startPostgres(): Promise<Backend> {
  const schema = `varlens_test_search_fuzz_${randomBytes(4).toString('hex')}`
  const pool = new Pool({ connectionString: PG_URL, max: 2 })
  await pool.query(`CREATE SCHEMA "${schema}"`)
  await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
  const created = await pool.query<{ id: string }>(
    `INSERT INTO "${schema}".cases (name, file_path, file_size, variant_count, created_at, genome_build)
     VALUES ('fuzz', '/fuzz.vcf', 0, $1, 0, 'GRCh38') RETURNING id`,
    [ROWS.length]
  )
  const caseId = Number(created.rows[0].id)
  await pool.query(
    `INSERT INTO "${schema}".variants
       (case_id, chr, pos, ref, alt, variant_type, gt_num, gene_symbol, consequence,
        omim_mim_number, func, transcript, cdna, aa_change)
     SELECT $1, 'chr1', r.pos, 'A', 'G', 'snv', '0/1', r.gene_symbol, r.consequence,
            r.omim_mim_number, r.func, r.transcript, r.cdna, r.aa_change
       FROM jsonb_to_recordset($2::jsonb) AS r(pos bigint, gene_symbol text, consequence text,
            omim_mim_number text, func text, transcript text, cdna text, aa_change text)`,
    [caseId, JSON.stringify(ROWS)]
  )
  const client = await pool.connect()
  await new PostgresCohortSummaryRepository().incrementalAdd({ schema, client, caseId } as never)
  client.release()
  const variants = new PostgresVariantReadRepository(pool, schema)
  const cohort = new PostgresCohortRepository(pool, schema)
  return {
    inCase: async (query) => {
      const filter = { case_id: caseId, search_query: query }
      const all = await variants.queryVariants(filter, 1000, 0, undefined, true)
      // A short page and a count are read in other ways (postgres-search-page.ts).
      const page = await variants.queryVariants(filter, 5)
      expect([page.total_count, positions(page.data)], query).toEqual([
        all.data.length,
        positions(all.data).slice(0, 5)
      ])
      return positions(all.data)
    },
    inCohort: async (query) =>
      positions((await cohort.queryVariants(cohortQuery(query))).data as never),
    close: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await pool.end()
    }
  }
}

// ── The comparison ────────────────────────────────────────────────────────

describe.each([
  ['SQLite', startSqlite, process.env.VARLENS_POSTGRES_ONLY !== '1'] as const,
  ['PostgreSQL', startPostgres, RUN] as const
])('random searches: %s', (_name, start, isEnabled) => {
  let backend: Backend

  beforeAll(async () => {
    if (isEnabled) backend = await start()
  }, 120_000)
  afterAll(async () => backend?.close(), 60_000)

  it.skipIf(!isEnabled)(
    `${EXPRESSIONS} expressions find what their text says, in both views`,
    async () => {
      state = 42
      const wrong: unknown[] = []
      const matching = new Set<number>()
      for (let i = 0; i < EXPRESSIONS; i++) {
        const node = expression(3)
        const query = typed(node)
        for (const [view, matches] of [
          ['inCase', inCase],
          ['inCohort', inCohort]
        ] as const) {
          const expected = positions(ROWS.filter((row) => holds(node, row, matches)))
          const found = await backend[view](query)
          matching.add(expected.length)
          if (JSON.stringify(found) !== JSON.stringify(expected))
            wrong.push({ view, query, found, expected })
        }
      }
      expect(wrong.slice(0, 5)).toEqual([])
      // Not a test of empty or full results only.
      expect(matching.size).toBeGreaterThan(40)
    },
    120_000
  )
})
