/**
 * The cohort view's tag, annotation and inheritance filters on both backends,
 * compared with a computation in JavaScript (helpers/cohort-carrier-model.ts)
 * over some hundred small random cohorts and random filters.
 *
 * The PostgreSQL half is gated by VARLENS_RUN_POSTGRES_E2E=1.
 */
import { randomBytes } from 'node:crypto'

import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import type { CohortPaginatedResult, CohortSearchParams } from '../../../src/shared/types/cohort'
import {
  matchingRows,
  randomCohort,
  randomFilter,
  type ModelCohort
} from './helpers/cohort-carrier-model'
import { keyOf, ROOT_TABLES, tableRows } from './helpers/cohort-carrier-rows'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const DATASETS = 250
const FILTERS_PER_DATASET = 10

/** One backend: loads a cohort, and reads the rows, the count and the export of a filter. */
interface Backend {
  load: (cohort: ModelCohort) => Promise<void>
  read: (filter: CohortSearchParams) => Promise<{ page: string[]; count: number }>
  export: (filter: CohortSearchParams) => Promise<string[]>
}

/**
 * Rows and count as the view asks for them: the page without a count, then the count
 * without rows. A page that brings the total with it must bring the right one.
 */
async function readAsView(
  filter: CohortSearchParams,
  query: (params: CohortSearchParams) => CohortPaginatedResult | Promise<CohortPaginatedResult>
): Promise<{ page: string[]; count: number }> {
  const page = await query({ ...filter, limit: 1000, _count_needed: false })
  const { data, total_count } = await query({ ...filter, limit: 0, _count_needed: true })
  expect(data).toEqual([])
  if (page.counted === true) expect(page.total_count, JSON.stringify(filter)).toBe(total_count)
  const small = await query({ ...filter, limit: 2, _count_needed: false })
  expect(small.data.map(keyOf), JSON.stringify(filter)).toEqual(page.data.slice(0, 2).map(keyOf))
  if (small.counted === true) expect(small.total_count, JSON.stringify(filter)).toBe(total_count)
  return { page: page.data.map(keyOf), count: total_count }
}

/** Compares every dataset and filter; returns how many filters matched a row. */
async function compareWithModel(backend: Backend): Promise<number> {
  let matched = 0
  for (let seed = 1; seed <= DATASETS; seed++) {
    const cohort = randomCohort(seed)
    await backend.load(cohort)
    for (let index = 0; index < FILTERS_PER_DATASET; index++) {
      const filter = randomFilter(seed * 1000 + index)
      const expected = matchingRows(cohort, filter).sort()
      const actual = await backend.read(filter)
      const label = `dataset ${seed}, filter ${index}: ${JSON.stringify(filter)}`
      expect(actual.page.sort(), label).toEqual(expected)
      expect(actual.count, label).toBe(expected.length)
      // The export runs the same conditions; some filters per dataset are enough.
      if (index < 3) expect((await backend.export(filter)).sort(), label).toEqual(expected)
      if (expected.length > 0) matched++
    }
  }
  return matched
}

/** Enough filters must match something, or the comparison would prove little. */
const MIN_MATCHED = (DATASETS * FILTERS_PER_DATASET) / 5

describe.skipIf(process.env.VARLENS_POSTGRES_ONLY === '1')(
  'cohort carrier filters equal their definition — SQLite',
  () => {
    let db: DatabaseService
    beforeAll(() => {
      db = new DatabaseService(':memory:')
      const tag = db.database.prepare(
        'INSERT OR REPLACE INTO tags (id, name, color, created_at) VALUES (?, ?, ?, 0)'
      )
      for (const id of [1, 2, 3]) tag.run(id, `model-${id}`, '#000000')
    })
    afterAll(() => db.close())

    it(`${DATASETS} random cohorts`, { timeout: 120_000 }, async () => {
      const backend: Backend = {
        load: async (cohort) => {
          db.database.transaction(() => {
            for (const table of ROOT_TABLES) db.database.exec(`DELETE FROM ${table}`)
            for (const { table, columns, rows } of tableRows(cohort)) {
              const placeholders = columns.replace(/\w+/g, '?')
              const insert = db.database.prepare(
                `INSERT INTO ${table} (${columns}) VALUES (${placeholders})`
              )
              for (const row of rows) insert.run(...row)
            }
          })()
          db.cohortSummary.rebuild()
        },
        read: (filter) => readAsView(filter, (params) => db.cohort.getCohortVariants(params)),
        export: async (filter) => [...db.cohort.iterateCohortVariants(filter, 1000)].map(keyOf)
      }
      expect(await compareWithModel(backend)).toBeGreaterThan(MIN_MATCHED)
    })
  }
)

describe.skipIf(!RUN)('cohort carrier filters equal their definition — PostgreSQL', () => {
  const schema = `vt_carrier_filters_${randomBytes(4).toString('hex')}`
  let pool: Pool
  let client: PoolClient

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL, max: 3 })
    client = await pool.connect()
    await client.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    await client.query(
      `INSERT INTO "${schema}".tags (id, name, color, created_at)
         SELECT id, 'model-' || id, '#000000', 0 FROM generate_series(1, 3) id
         ON CONFLICT (id) DO UPDATE SET name = excluded.name`
    )
  }, 120_000)
  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    client.release()
    await pool.end()
  }, 120_000)

  /** The base tables behind the views that hide unfinished cases. */
  const baseTable = (table: string): string =>
    `"${schema}".${table === 'cases' || table === 'variants' ? `${table}_all` : table}`

  it(`${DATASETS} random cohorts`, { timeout: 180_000 }, async () => {
    const repo = new PostgresCohortRepository(pool, schema)
    const backend: Backend = {
      load: async (cohort) => {
        await client.query('BEGIN')
        for (const table of ROOT_TABLES) await client.query(`DELETE FROM ${baseTable(table)}`)
        for (const { table, columns, rows } of tableRows(cohort)) {
          if (rows.length === 0) continue
          let index = 0
          const values = rows.map((row) => `(${row.map(() => `$${++index}`).join(', ')})`)
          await client.query(
            `INSERT INTO ${baseTable(table)} (${columns}) VALUES ${values.join(', ')}`,
            rows.flat()
          )
        }
        await new PostgresCohortSummaryRepository().rebuild({ schema, client: client as never })
        await client.query('COMMIT')
      },
      read: (filter) => readAsView(filter, (params) => repo.queryVariants(params)),
      export: async (filter) => {
        const keys: string[] = []
        for await (const row of repo.streamCohortRows(filter)) keys.push(keyOf(row))
        return keys
      }
    }
    expect(await compareWithModel(backend)).toBeGreaterThan(MIN_MATCHED)
  })
})
