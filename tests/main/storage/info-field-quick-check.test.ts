// @vitest-environment node
/**
 * The SQL of an `info.<KEY>` filter takes short ways to the exact answer
 * (`info-field-filter.ts`): a quick check first on SQLite, a single look on PostgreSQL. These
 * values are the ones where that could go wrong. No row may be lost, on either database:
 * SQLite always; PostgreSQL when VARLENS_RUN_POSTGRES_E2E=1 (`make pg-up`).
 */
import Database from 'better-sqlite3-multiple-ciphers'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { infoFieldFilterSql } from '../../../src/shared/filters/info-field-filter'
import { readInfoValue } from '../../../src/shared/filters/info-value'
import type { ColumnFilter } from '../../../src/shared/types/column-filters'

const RUN_PG = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const TEXTS = [
  ...['59', '59.0', '5.9e1', '590E-1', '059', '+59', ' 59', '59 ', '59x', '59,60', '5 9', '-59'],
  ...['58.999999999999', '58.9999999999999', '59.0000000000001', '59.00000001', '60', '5', '590'],
  ...['0', '-0', '0.0', '0e5', '0.1', '0.10', '.1', '1e-1', '0.30000000000000004', '0.3'],
  ...['1e-5', '1e999', '-1e999', '1e1000', '5e-324', '1.7976931348623157e308'],
  ...['9007199254740992', '407480967.39801129699', '0x1p3', '59e', '59xx', '59x'],
  ...[60, 61, 62, 63, 70].map((zeros) => `59.${'0'.repeat(zeros)}`),
  ...[61, 62, 63].map((blanks) => `59${' '.repeat(blanks)}`),
  ...['.', '', 'abc', 'NaN', 'Infinity', '-inf', 'true', 'null', '0x3B', '"59"', '[59]', '٥'],
  ...['a\\"DP":59', "o'clock", '%', '_', '\t59\n']
]
const INFOS: string[] = [
  ...TEXTS.map((DP) => JSON.stringify({ AC: '59', DP, note: 'x"DP":"59' })),
  ...[59, 59.5, 0, -59, 1e21, 1e-7, 0.1].map((DP) => JSON.stringify({ DP })),
  '{ "DP" : "5\\u0039" }',
  // The key where it is not one, twice as another, or in an object of its own.
  '{"note":"DP","DP": "59"}',
  '{"note":"DP"}',
  '{"note":"\\"DP\\":\\"59\\""}',
  '{"X\\"DP":"59"}',
  '{"X\\"DP":"59","DP":"60"}',
  '{"\\u0044P":"59"}',
  '{"XDP":"59","DPX":"59","dp":"59"}',
  '{"own":{"DP":"59"}}',
  '{"own":{"DP":"60"},"DP":"59"}',
  '{"note":"{","DP":"59"}',
  '{"DP":"59","path":"C:\\\\"}',
  '{"own":["DP","59"]}',
  '{"DP":null}',
  '{"AC":"59"}',
  '{}'
]
const VALUES = [
  ...[59, '59', '59.0', '059', '5.9e1', 0, '-0', 0.1, '0.10', 0.3, '1e-5', -59, 1e21, '1e-7'],
  ...['9007199254740992', '1.7976931348623157e308', '5e-324'],
  ...['abc', '.', '', 'true', '1e999', "o'clock", '٥']
]
const isNumber = (v: string | number): boolean =>
  String(v).trim() !== '' && Number.isFinite(Number(v))
const NUMBERS = VALUES.filter(isNumber)

const FILTERS = [
  ...VALUES.flatMap((value) => [
    { operator: '=', value },
    { operator: '!=', value }
  ]),
  ...NUMBERS.flatMap((value) => ['<', '<=', '>', '>='].map((operator) => ({ operator, value }))),
  ...NUMBERS.flatMap((low) =>
    [59, 60, '1e21'].map((high) => ({ operator: 'between', value: [low, high] }))
  ),
  { operator: 'in', value: ['59', '0.1'] },
  { operator: 'in', value: ['59', 'abc', '.'] },
  { operator: 'in', value: ['5e-324', '60'] },
  { operator: 'in', value: ['59', '0x1p3'] },
  // SQLite reads this one as another double than JavaScript: the same text has to do.
  { operator: '=', value: '407480967.39801129699' },
  { operator: '!=', value: '407480967.39801129699' },
  { operator: 'in', value: Array.from({ length: 150 }, (_, i) => `${i}`) },
  { operator: 'is_null', value: '' },
  { operator: 'not_null', value: '' }
] as ColumnFilter[]

/** What the filter means, without any SQL. */
function keeps(info: string, { operator, value }: ColumnFilter): boolean {
  const { present, text, num } = readInfoValue(info, 'DP')
  const values = (Array.isArray(value) ? value : [value]).map(String)
  const numbers = values.filter(isNumber).map(Number)
  const equals = (text !== null && values.includes(text)) || (num !== null && numbers.includes(num))
  if (operator === '=' || operator === 'in') return equals
  if (operator === '!=') return present && !equals
  if (operator === 'is_null') return !present
  if (operator === 'not_null') return present
  if (num === null) return false
  if (operator === 'between') return num >= numbers[0] && num <= numbers[1]
  if (operator === '<') return num < numbers[0]
  if (operator === '<=') return num <= numbers[0]
  return operator === '>' ? num > numbers[0] : num >= numbers[0]
}

function queryOf(
  filter: ColumnFilter,
  dialect: 'sqlite' | 'postgres'
): { text: string; values: Array<string | number> } {
  const values: Array<string | number> = []
  const bind = (v: string | number): string => {
    values.push(v)
    return dialect === 'sqlite' ? '?' : `$${values.length}`
  }
  const where = infoFieldFilterSql('DP', filter, { dialect, infoJson: 't.info', bind })
  return { text: `SELECT t.info FROM quick_check t WHERE ${where} ORDER BY t.id`, values }
}

const labelled = FILTERS.map((filter) => [JSON.stringify(filter), filter] as const)

// Each mention parses the INFO of the row again, for every carrier of a cohort.
it.each([
  [{ operator: '>=', value: 10 }, 1],
  [{ operator: '=', value: '59' }, 1],
  [{ operator: 'in', value: ['59', '0.1'] }, 1],
  [{ operator: '=', value: 'PASS' }, 1],
  [{ operator: '!=', value: '59' }, 2],
  [{ operator: 'between', value: [1, 2] }, 2]
] satisfies Array<[ColumnFilter, number]>)('PostgreSQL for %o: INFO %i times', (filter, times) => {
  expect(queryOf(filter, 'postgres').text.match(/::jsonb/g)).toHaveLength(times)
})

describe('quick check of an INFO filter: SQLite', () => {
  let db: Database.Database

  beforeAll(() => {
    db = new Database(':memory:')
    db.exec('CREATE TABLE quick_check (id INTEGER PRIMARY KEY, info TEXT)')
    const insert = db.prepare('INSERT INTO quick_check (info) VALUES (?)')
    for (const info of INFOS) insert.run(info)
  })
  afterAll(() => db.close())

  it.each(labelled)('%s', (_label, filter) => {
    const { text, values } = queryOf(filter, 'sqlite')
    const found = db.prepare(text).pluck().all(values)
    expect(found).toEqual(INFOS.filter((info) => keeps(info, filter)))
  })
})

describe.skipIf(!RUN_PG)('quick check of an INFO filter: PostgreSQL', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL, max: 1 })
    await pool.query('CREATE TEMP TABLE quick_check (id SERIAL PRIMARY KEY, info TEXT)')
    await pool.query('INSERT INTO quick_check (info) SELECT unnest($1::text[])', [INFOS])
  })
  afterAll(() => pool.end())

  it.each(labelled)('%s', async (_label, filter) => {
    const { rows } = await pool.query(queryOf(filter, 'postgres'))
    expect(rows.map((row) => row.info)).toEqual(INFOS.filter((info) => keeps(info, filter)))
  })

  // PostgreSQL compares every digit, also those that a double does not have.
  it.each([
    ['1E-400', { operator: '>', value: 0 }, 1],
    ['407480967.39801129699', { operator: '=', value: '407480967.3980113' }, 0],
    ['1E-400', { operator: '=', value: 0 }, 0],
    ['-1E-400', { operator: '<', value: 0 }, 1],
    ['123456789012345678', { operator: '<', value: '123456789012345678' }, 1],
    ['123456789012345680', { operator: '=', value: '123456789012345678' }, 1]
  ] satisfies Array<[string, ColumnFilter, number]>)('%s with %o', async (DP, filter, found) => {
    const { text, values } = queryOf(filter, 'postgres')
    const only = `WITH quick_check (id, info) AS (VALUES (1, $${values.length + 1}::text)) ${text}`
    const { rows } = await pool.query(only, [...values, JSON.stringify({ DP })])
    expect(rows).toHaveLength(found)
  })
})
