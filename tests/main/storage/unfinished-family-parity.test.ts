/**
 * A family is not judged by a segregation mode while a member that the mode reads
 * is being imported, or after its import failed: the variants still missing would
 * pass as absent, an inherited variant as de novo. Both backends, both views.
 *
 * The PostgreSQL half is gated by VARLENS_RUN_POSTGRES_E2E=1.
 */
import { randomBytes } from 'node:crypto'

import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCaseLifecycleRepository } from '../../../src/main/storage/postgres/PostgresCaseLifecycleRepository'
import { PostgresAnalysisGroupsRepository } from '../../../src/main/storage/postgres/PostgresAnalysisGroupsRepository'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import { PostgresVariantReadRepository } from '../../../src/main/storage/postgres/PostgresVariantReadRepository'
import type { ListedAnalysisGroup } from '../../../src/shared/ipc/domains/analysis-groups'
import type { CohortSearchParams } from '../../../src/shared/types/cohort'
import type { VariantFilter } from '../../../src/shared/types/database'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const CHILD = 1
const MEMBERS = [
  { id: CHILD, role: 'proband', status: 'affected' },
  { id: 2, role: 'father', status: 'unaffected' },
  { id: 3, role: 'mother', status: 'unaffected' },
  { id: 4, role: 'sibling', status: 'affected' },
  { id: 5, role: 'other', status: 'unknown' }
]
/** Case, chromosome, position, genotype; the gene is that of the thousand. */
const VARIANTS: Array<[number, string, number, string]> = [
  [CHILD, '1', 1000, '0/1'],
  [CHILD, '1', 2000, '1/1'],
  [2, '1', 2000, '0/1'],
  [3, '1', 2000, '0/1'],
  [CHILD, '1', 3000, '0/1'],
  [2, '1', 3000, '0/1'],
  [CHILD, '1', 3001, '0/1'],
  [3, '1', 3001, '0/1'],
  [CHILD, '1', 4000, '0/1'],
  [4, '1', 4000, '0/1'],
  [CHILD, 'X', 50_000_000, '1'],
  [3, 'X', 50_000_000, '0/1'],
  [CHILD, 'X', 60_000_000, '1'],
  [4, 'X', 60_000_000, '1']
]
/** What each mode finds, and the members that it does so without. */
const MODES: Array<[string, number[], string[]]> = [
  ['de_novo', [1000, 4000, 60_000_000], ['sibling', 'other']],
  ['autosomal_recessive', [2000], ['sibling', 'other']],
  ['compound_het', [3000, 3001], ['sibling', 'other']],
  ['autosomal_dominant', [4000], ['other']],
  ['x_recessive', [50_000_000], ['sibling', 'other']],
  ['x_dominant', [60_000_000], ['other']]
]

interface Backend {
  setStatus: (caseId: number, status: string) => Promise<unknown>
  caseView: (filter: VariantFilter) => Promise<Array<{ pos: number }>>
  cohortView: (filter: CohortSearchParams) => Promise<Array<{ pos: number }>>
  families: () => Promise<ListedAnalysisGroup[]>
}

function describeModes(backend: () => Backend, unfinished: string): void {
  const positions = (rows: Array<{ pos: number }>): number[] =>
    rows.map((row) => Number(row.pos)).sort((a, b) => a - b)

  async function expectFound(mode: string, expected: number[], label: string): Promise<void> {
    const { caseView, cohortView } = backend()
    const filter = { inheritance_modes: [mode], analysis_group_id: 1 }
    expect(positions(await caseView({ ...filter, case_id: CHILD })), `${label}, case`).toEqual(
      expected
    )
    expect(positions(await cohortView(filter)), `${label}, cohort`).toEqual(expected)
    const any = await cohortView({ inheritance_modes: [mode] })
    expect(positions(any), `${label}, any family`).toEqual(expected)
    // The rows' own table starts at the carriers for some modes, at the summary for others.
    const both = await cohortView({ inheritance_modes: [mode, 'homozygous'] })
    const homozygous = positions(await cohortView({ inheritance_modes: ['homozygous'] }))
    expect(positions(both), `${label}, or homozygous`).toEqual(
      [...new Set([...expected, ...homozygous])].sort((a, b) => a - b)
    )
  }

  it.each(MODES)('%s', async (mode, found, withoutRoles) => {
    await expectFound(mode, found, 'all complete')
    for (const { id, role } of MEMBERS.slice(1)) {
      await backend().setStatus(id, unfinished)
      await expectFound(mode, withoutRoles.includes(role) ? found : [], `${role} incomplete`)
      await backend().setStatus(id, 'ready')
    }
  })

  it('the list of families names the members that a mode waits for', async () => {
    const names = async () => (await backend().families()).map((f) => f.unfinished_members)
    expect(await names()).toEqual([undefined])
    for (const { id } of MEMBERS.slice(1)) await backend().setStatus(id, unfinished)
    expect(await names()).toEqual([
      [
        { case_name: 'C2', role: 'father' },
        { case_name: 'C3', role: 'mother' },
        { case_name: 'C4', role: 'sibling' }
      ]
    ])
    for (const { id } of MEMBERS.slice(1)) await backend().setStatus(id, 'ready')
  })
}

/** The rows as INSERT statements; `cases` and `variants` are named by the backend. */
function seedSql(table: (name: string) => string): string[] {
  const values = (rows: Array<Array<string | number>>): string =>
    rows
      .map((row) => `(${row.map((v) => (typeof v === 'string' ? `'${v}'` : v)).join(', ')})`)
      .join(', ')
  return [
    `INSERT INTO ${table('cases')} (id, name, file_path, file_size, created_at, genome_build, import_status)
     VALUES ${values(MEMBERS.map(({ id }) => [id, `C${id}`, '/x', 0, 0, 'GRCh38', 'ready']))}`,
    `INSERT INTO ${table('analysis_groups')} (id, name, group_type, created_at, updated_at)
     VALUES (1, 'F1', 'family', 0, 0)`,
    `INSERT INTO ${table('analysis_group_members')} (group_id, case_id, role, affected_status)
     VALUES ${values(MEMBERS.map(({ id, role, status }) => [1, id, role, status]))}`,
    `INSERT INTO ${table('variants')} (case_id, chr, pos, ref, alt, variant_type, gene_symbol, gt_num)
     VALUES ${values(
       VARIANTS.map(([caseId, chr, pos, gt]) => [
         ...[caseId, chr, pos, 'A', 'G', 'snv'],
         ...[`G${Math.floor(pos / 1000)}`, gt]
       ])
     )}`
  ]
}

describe('a family with an incomplete member — SQLite', () => {
  let db: DatabaseService
  beforeAll(() => {
    db = new DatabaseService(':memory:')
    for (const statement of seedSql((name) => name)) db.database.exec(statement)
    db.cohortSummary.rebuild()
  })
  afterAll(() => db.close())

  describeModes(
    () => ({
      setStatus: async (caseId, status) =>
        db.database.prepare('UPDATE cases SET import_status = ? WHERE id = ?').run(status, caseId),
      caseView: async (filter) => db.variants.getVariants(filter, 50, 0).data,
      cohortView: async (filter) => db.cohort.getCohortVariants(filter).data,
      families: async () => db.analysisGroups.listGroups()
    }),
    'provisional'
  )
})

describe.skipIf(!RUN)('a family with an incomplete member — PostgreSQL', () => {
  const schema = `vt_unfinished_${randomBytes(4).toString('hex')}`
  let pool: Pool
  let client: PoolClient
  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL, max: 3 })
    client = await pool.connect()
    await client.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    const base = (name: string): string =>
      `"${schema}".${name === 'cases' || name === 'variants' ? `${name}_all` : name}`
    for (const statement of seedSql(base)) await client.query(statement)
    await client.query('BEGIN')
    await new PostgresCohortSummaryRepository().rebuild({ schema, client: client as never })
    await client.query('COMMIT')
  }, 120_000)
  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    client.release()
    await pool.end()
  }, 120_000)

  describeModes(
    () => ({
      setStatus: (caseId, status) =>
        client.query(`UPDATE "${schema}".cases_all SET import_status = $1 WHERE id = $2`, [
          status,
          caseId
        ]),
      caseView: async (filter) =>
        (await new PostgresVariantReadRepository(pool, schema).queryVariants(filter, 50, 0)).data,
      cohortView: async (filter) =>
        (await new PostgresCohortRepository(pool, schema).queryVariants(filter)).data,
      families: () => new PostgresAnalysisGroupsRepository(pool, schema).listGroups()
    }),
    'importing'
  )

  it('names a member that is being deleted as before', async () => {
    await new PostgresCaseLifecycleRepository(pool, schema).hideCase(2)
    const [family] = await new PostgresAnalysisGroupsRepository(pool, schema).listGroups()
    expect(family.unfinished_members).toEqual([{ case_name: 'C2', role: 'father' }])
  })
})
