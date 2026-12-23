/**
 * Every cohort order is total (#743): summary rows that share an allele, in two
 * genome builds or as two variant types, keep one order on every page and in
 * the export. Both backends get the same cases, one per build; their summary
 * rows are then stored in the reverse order, so that no order comes for free.
 *
 * The PostgreSQL half is gated by VARLENS_RUN_POSTGRES_E2E=1.
 */
import { randomBytes } from 'node:crypto'

import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { CHR_RANK_CVS_INDEX } from '../../../src/main/database/chr-rank-indexes'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import { cohortOrderByClause } from '../../../src/shared/sql/chromosome-order'
import type { CohortSearchParams } from '../../../src/shared/types/cohort'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const BUILDS = ['GRCh37', 'GRCh38', 'T2T-CHM13']
const TYPES = ['cnv', 'indel', 'snv', 'sv']
/** One allele at two positions, in every build and as every type; equal in every sortable column. */
const EXPECTED = [100, 200].flatMap((pos) =>
  TYPES.flatMap((type) => BUILDS.map((build) => `${pos}:${type}:${build}`))
)
const caseSql = (build: string): string =>
  `(name, file_path, file_size, created_at, genome_build)
     VALUES ('${build}', '/tmp/${build}.vcf', 0, 0, '${build}')`
const VARIANT_VALUES = [100, 200].flatMap((pos) =>
  TYPES.map((type) => `(?, '1', ${pos}, 'N', '<DEL>', '${type}', 'GENE', 'HIGH', 0.01, '0/1')`)
)
const VARIANT_COLUMNS =
  '(case_id, chr, pos, ref, alt, variant_type, gene_symbol, consequence, gnomad_af, gt_num)'
/** Rewrites the summary in the reverse of the expected order. */
const reverseSummarySql = (table: string): string => `
  CREATE TEMP TABLE reversed AS SELECT * FROM ${table};
  DELETE FROM ${table};
  INSERT INTO ${table} SELECT * FROM reversed
    ORDER BY pos DESC, variant_type DESC, genome_build DESC;
  DROP TABLE reversed`

const SORTS: CohortSearchParams[] = [
  { sort_by: 'chr', sort_order: 'asc' },
  { sort_by: 'chr', sort_order: 'desc' },
  { sort_by: 'gene_symbol', sort_order: 'asc' },
  { sort_by: 'gnomad_af', sort_order: 'desc' },
  { sort_by: 'consequence', sort_order: 'asc' },
  { sort_by: 'carrier_count', sort_order: 'asc' },
  { sort_by: 'carrier_count', sort_order: 'desc' }
]

const rowKey = (row: object): string => {
  const { pos, variant_type, genome_build } = row as Record<string, unknown>
  return `${String(pos)}:${String(variant_type)}:${String(genome_build)}`
}

/** All rows, read in pages that cut through the rows of one allele. */
async function readPages(
  params: CohortSearchParams,
  page: (params: CohortSearchParams) => Promise<{ data: object[] }>
): Promise<string[]> {
  const keys: string[] = []
  for (let offset = 0; offset < EXPECTED.length; offset += 5) {
    const { data } = await page({ ...params, limit: 5, offset })
    keys.push(...data.map(rowKey))
  }
  return keys
}

describe('cohort order over rows that share an allele — SQLite', () => {
  let db: DatabaseService

  beforeAll(() => {
    db = new DatabaseService(':memory:')
    BUILDS.forEach((build, index) => {
      db.database.exec(`INSERT INTO cases ${caseSql(build)}`)
      db.database.exec(
        `INSERT INTO variants ${VARIANT_COLUMNS}
           VALUES ${VARIANT_VALUES.join(', ').replaceAll('?', String(index + 1))}`
      )
    })
    db.cohortSummary.rebuild()
    db.database.exec(reverseSummarySql('cohort_variant_summary'))
  })
  afterAll(() => db.close())

  it.each(SORTS)('pages and export agree: $sort_by $sort_order', async (sort) => {
    const pages = await readPages(sort, async (params) => db.cohort.getCohortVariants(params))
    expect(pages).toEqual(EXPECTED)
    expect([...db.cohort.iterateCohortVariants(sort, 1000)].map(rowKey)).toEqual(EXPECTED)
  })

  it('reads the chromosome sort from its index without sorting', () => {
    const plan = db.database
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM cohort_variant_summary ${cohortOrderByClause('chr', 'chr', 'asc')}`
      )
      .all() as Array<{ detail: string }>
    const details = plan.map((step) => step.detail).join(' | ')
    expect(details).toContain(CHR_RANK_CVS_INDEX)
    expect(details).not.toContain('TEMP B-TREE')
  })
})

describe.skipIf(!RUN)('cohort order over rows that share an allele — PostgreSQL', () => {
  const schema = `vt_total_order_${randomBytes(4).toString('hex')}`
  let pool: Pool

  beforeAll(async () => {
    const provisioner = new Client({ connectionString: PG_URL })
    await provisioner.connect()
    await provisioner.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
    await provisioner.end()
    pool = new Pool({ connectionString: PG_URL, max: 2 })
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    const client = await pool.connect()
    for (const build of BUILDS) {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO "${schema}".cases ${caseSql(build)} RETURNING id`
      )
      await client.query(
        `INSERT INTO "${schema}".variants ${VARIANT_COLUMNS}
           VALUES ${VARIANT_VALUES.join(', ').replaceAll('?', String(rows[0].id))}`
      )
    }
    await new PostgresCohortSummaryRepository().rebuild({ schema, client: client as never })
    await client.query(reverseSummarySql(`"${schema}".cohort_variant_summary`))
    client.release()
  }, 120_000)

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await pool.end()
  }, 120_000)

  it.each(SORTS)('pages and export agree: $sort_by $sort_order', async (sort) => {
    const repo = new PostgresCohortRepository(pool, schema)
    expect(await readPages(sort, (params) => repo.queryVariants(params))).toEqual(EXPECTED)
    const exported: string[] = []
    for await (const row of repo.streamCohortRows(sort)) exported.push(rowKey(row))
    expect(exported).toEqual(EXPECTED)
  })
})
