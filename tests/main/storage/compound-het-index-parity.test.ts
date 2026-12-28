/**
 * The compound-het filters find the same rows with the index and without it, on both
 * backends and in both views, whatever happens to the cohort in between: a case is
 * imported or deleted, a family or a variant changes, the summary is rebuilt, also by an
 * earlier version that knows no index. Compared
 * with a computation in JavaScript over random cohorts (helpers/cohort-carrier-model.ts).
 *
 * The PostgreSQL half is gated by VARLENS_RUN_POSTGRES_E2E=1.
 */
import { randomBytes } from 'node:crypto'

import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { openImportSummarySession } from '../../../src/main/database/cohort-summary-case-add'
import {
  compoundHetIndexNeedsFill,
  fillCompoundHetIndexStep,
  readableCompoundHetIndex
} from '../../../src/main/database/compound-het-index'
import {
  fillCompoundHetIndexStep as fillPostgresIndexStep,
  readableCompoundHetIndex as readablePostgresIndex
} from '../../../src/main/storage/postgres/compound-het-index-job'
import { lockSummaryForWrite } from '../../../src/main/storage/postgres/cohort-summary-lock'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCaseLifecycleRepository } from '../../../src/main/storage/postgres/PostgresCaseLifecycleRepository'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import { PostgresVariantReadRepository } from '../../../src/main/storage/postgres/PostgresVariantReadRepository'
import {
  deleteCasesIncrementally,
  openSummaryRemovalForDelete
} from '../../../src/main/workers/delete-operations'
import {
  UPDATE_PER_CASE_ANNOTATION_FLAGS_SQL,
  variantSummaryInsertSql
} from '../../../src/shared/sql/cohort-summary-rebuild'
import { COMPOUND_HET_MODES } from '../../../src/shared/sql/compound-het-index-sql'
import type { CohortPaginatedResult, CohortSearchParams } from '../../../src/shared/types/cohort'
import type { VariantFilter } from '../../../src/shared/types/database'
import {
  matchingRows,
  randomFamilyCohort,
  randomFilter,
  randomSource,
  withoutCase,
  type ModelCohort
} from './helpers/cohort-carrier-model'
import { keyOf, ROOT_TABLES, tableRows, type TableRows } from './helpers/cohort-carrier-rows'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const SQLITE_COHORTS = 100
const POSTGRES_COHORTS = 25
const FILTERS_PER_STATE = 4
/** One step of the job reads so many variants: a case takes several. */
const VARIANTS_PER_STEP = 3

interface Backend {
  /** Statements name the base tables; `$1` style parameters are not needed. */
  run: (sql: string) => Promise<unknown>
  insert: (rows: TableRows[]) => Promise<unknown>
  rebuild: () => Promise<unknown>
  /** Makes an imported case visible, the way an import does. */
  publish: (caseId: number) => Promise<unknown>
  deleteCase: (caseId: number) => Promise<unknown>
  /** Writes rows of the summary again as versions without the index do: they get new ids. */
  previousVersion: () => Promise<unknown>
  /** One step of the job; false when nothing is left. */
  fill: (variants?: number) => Promise<boolean>
  readable: () => Promise<{ twins: boolean } | null>
  cohortView: (params: CohortSearchParams) => CohortPaginatedResult | Promise<CohortPaginatedResult>
  caseView: (filter: VariantFilter) => Promise<object[]>
}

const MODES = [
  ...[['compound_het'], ['candidate_compound_het'], ['compound_het', 'candidate_compound_het']],
  ...[
    ['compound_het', 'de_novo'],
    ['compound_het', 'homozygous'],
    ['candidate_compound_het', 'autosomal_recessive']
  ]
]

function compoundHetFilter(seed: number): CohortSearchParams {
  const random = randomSource(seed)
  const filter = randomFilter(seed)
  // The model's gene is that of the locus; one test below changes it for a single carrier.
  delete filter.search_term
  if (random.chance(0.5)) {
    delete filter.tag_ids
    delete filter.starred_only
    delete filter.acmg_classifications
    delete filter.has_comment
    delete filter.column_filters
  }
  filter.inheritance_modes = random.pick(MODES)
  if (random.chance(0.4)) filter.analysis_group_id = random.pick([1, 2])
  if (random.chance(0.3)) filter.consider_phasing = random.chance(0.5)
  return filter
}

/** Every carrier's own view, put together: what the cohort lists. */
async function caseViews(
  backend: Backend,
  cohort: ModelCohort,
  mode: string,
  filter: Omit<VariantFilter, 'case_id'>
): Promise<string[]> {
  const found = new Set<string>()
  const buildOf = new Map(cohort.cases.map((c) => [c.id, c.build]))
  const views =
    mode === 'compound_het'
      ? cohort.members
          .filter(
            (m) => m.role === 'proband' || (m.role === 'sibling' && m.affected === 'affected')
          )
          .map((m) => ({ case_id: m.caseId, analysis_group_id: m.group }))
      : cohort.cases.map((c) => ({ case_id: c.id }))
  for (const view of views) {
    if (!cohort.cases.some((c) => c.id === view.case_id && c.ready)) continue
    const rows = await backend.caseView({ ...filter, ...view, inheritance_modes: [mode] })
    for (const row of rows) {
      found.add(keyOf({ ...row, genome_build: buildOf.get(view.case_id) }))
    }
  }
  return [...found].sort()
}

async function compare(
  backend: Backend,
  cohort: ModelCohort,
  seed: number,
  state: string
): Promise<number> {
  let matched = 0
  for (let index = 0; index < FILTERS_PER_STATE; index++) {
    const filter = compoundHetFilter(seed * 1000 + index)
    const label = `dataset ${seed}, ${state}: ${JSON.stringify(filter)}`
    const expected = matchingRows(cohort, filter).sort()
    const page = await backend.cohortView({ ...filter, limit: 1000, _count_needed: false })
    expect(page.data.map(keyOf).sort(), label).toEqual(expected)
    if (page.counted === true) expect(page.total_count, label).toBe(expected.length)
    const { total_count } = await backend.cohortView({ ...filter, limit: 0, _count_needed: true })
    expect(total_count, label).toBe(expected.length)
    if (expected.length > 0) matched++
    // Small pages are looked for in a window first (compound-het-window-sql.ts).
    const paged: string[] = []
    for (let cursor: string | undefined; paged.length < expected.length;) {
      const paging = { limit: 2, offset: paged.length, cursor, _count_needed: false }
      const next = await backend.cohortView({ ...filter, ...paging })
      // A page says the total only if it knows it.
      if (next.counted === true) expect(next.total_count, label).toBe(expected.length)
      if (next.data.length === 0) break
      paged.push(...next.data.map(keyOf))
      cursor = index % 2 === 0 ? next.next_cursor : undefined
    }
    expect(paged, `${label}, in pages`).toEqual(page.data.map(keyOf))
  }
  return matched
}

/** Reads without the index, when it is half filled, and from it. */
async function compareAndFill(
  backend: Backend,
  cohort: ModelCohort,
  seed: number,
  state: string
): Promise<number> {
  const without = await compare(backend, cohort, seed, `${state}, before the index`)
  for (let steps = seed % 7; steps > 0 && (await backend.fill()); steps--);
  await compare(backend, cohort, seed, `${state}, index half filled`)
  while (await backend.fill());
  const carriers = cohort.variants.some(
    (v) =>
      cohort.cases.some((c) => c.id === v.caseId && c.ready) &&
      ![null, './.', '.', '0/0'].includes(v.gt)
  )
  if (carriers) expect(await backend.readable(), `dataset ${seed}, ${state}`).not.toBeNull()
  expect(await compare(backend, cohort, seed, `${state}, from the index`)).toBe(without)
  return without
}

async function oneCohort(backend: Backend, seed: number): Promise<number> {
  const random = randomSource(seed + 7)
  const all = randomFamilyCohort(seed)
  const added = random.pick(all.cases)
  let cohort = withoutCase(all, added.id)
  let matched = 0
  const step = async (state: string): Promise<void> => {
    matched += await compareAndFill(backend, cohort, seed, state)
  }

  for (const table of ROOT_TABLES) await backend.run(`DELETE FROM ${table}`)
  await backend.insert(tableRows(cohort))
  await backend.rebuild()
  await step('loaded')

  const own = <T extends { caseId: number }>(rows: T[]): T[] =>
    rows.filter((row) => row.caseId === added.id)
  await backend.insert(
    tableRows({
      cases: [{ ...added, ready: false }],
      members: [],
      variants: own(all.variants),
      global: []
    }).filter(({ table }) => table !== 'analysis_groups')
  )
  if (added.ready) await backend.publish(added.id)
  cohort = { ...all, members: cohort.members }
  await step('case imported')

  await backend.insert(
    tableRows({ cases: [], members: own(all.members), variants: [], global: [] }).filter(
      ({ table }) => table === 'analysis_group_members'
    )
  )
  cohort = all
  await step('member added')

  const member = random.pick(all.members)
  const role = random.pick(['proband', 'father', 'mother', 'other'] as const)
  await backend.run(
    `UPDATE analysis_group_members SET role = '${role}'
       WHERE group_id = ${member.group} AND case_id = ${member.caseId}`
  )
  cohort = { ...all, members: all.members.map((m) => (m === member ? { ...m, role } : m)) }
  const variant = random.pick(all.variants)
  if (variant !== undefined) {
    const gene = random.pick(['GENE1', 'GENE2'])
    await backend.run(`UPDATE variants SET gene_symbol = '${gene}' WHERE id = ${variant.id}`)
    cohort.variants = all.variants.map((v) => (v === variant ? { ...v, gene } : v))
  }
  await step('member and gene changed')

  const deleted = random.pick(cohort.cases.filter((c) => c.ready))
  await backend.deleteCase(deleted.id)
  cohort = withoutCase(cohort, deleted.id)
  await step('case deleted')

  await backend.previousVersion()
  await step('previous version wrote')

  // The case views read no index: once per cohort is enough.
  for (const mode of COMPOUND_HET_MODES) {
    for (const filter of [
      {},
      { gnomad_af_max: 0.01 },
      { tag_ids: [1, 2] },
      { starred_only: true, annotation_scope: 'case' as const }
    ]) {
      const label = `dataset ${seed}, case views, ${mode} ${JSON.stringify(filter)}`
      const expected = matchingRows(cohort, { ...filter, inheritance_modes: [mode] }).sort()
      expect(await caseViews(backend, cohort, mode, filter), label).toEqual(expected)
    }
  }

  await backend.rebuild()
  await step('rebuilt')
  return matched
}

async function compareCohorts(backend: Backend, cohorts: number): Promise<void> {
  let matched = 0
  for (let seed = 1; seed <= cohorts; seed++) matched += await oneCohort(backend, seed)
  // Enough filters must match something, or the comparison would prove little.
  expect(matched).toBeGreaterThan(cohorts * 7)
}

/** What makes the filters fast in a large cohort: with the index, no carrier is read. */
async function readsNoCarrier(backend: Backend): Promise<void> {
  const found = new Set<string>()
  for (let seed = 1; seed <= 10; seed++) {
    const cohort = randomFamilyCohort(seed)
    for (const table of ROOT_TABLES) await backend.run(`DELETE FROM ${table}`)
    await backend.insert(tableRows(cohort))
    await backend.rebuild()
    while (await backend.fill());
    // Leaves no note for the index: the app deletes variants only with their case.
    await backend.run('DELETE FROM variants')
    for (const mode of COMPOUND_HET_MODES) {
      for (const analysis_group_id of [undefined, 1, 2]) {
        const filter = { inheritance_modes: [mode], analysis_group_id }
        const { data } = await backend.cohortView({ ...filter, limit: 1000 })
        const expected = matchingRows(cohort, filter).sort()
        expect(data.map(keyOf).sort(), `${seed} ${JSON.stringify(filter)}`).toEqual(expected)
        if (expected.length > 0) found.add(mode)
      }
    }
  }
  expect([...found].sort()).toEqual([...COMPOUND_HET_MODES].sort())
}

/** Pages of a filter on the carrier come from the beginning of the index, which is not all. */
async function pagesReachAll(backend: Backend): Promise<void> {
  for (const table of ROOT_TABLES) await backend.run(`DELETE FROM ${table}`)
  await backend.run(
    `INSERT INTO cases (id, name, file_path, file_size, created_at) VALUES
       (1, 'child', '/1', 0, 0), (2, 'father', '/2', 0, 0), (3, 'mother', '/3', 0, 0)`
  )
  await backend.run(
    "INSERT INTO analysis_groups (id, name, group_type, created_at, updated_at) VALUES (1, 'F', 'family', 0, 0)"
  )
  await backend.run(
    `INSERT INTO analysis_group_members (group_id, case_id, role, affected_status) VALUES
       (1, 1, 'proband', 'affected'), (1, 2, 'father', 'unaffected'), (1, 3, 'mother', 'unaffected')`
  )
  // 60 variants of one gene, in turn from each parent; every third has a low depth.
  const calls: string[] = []
  for (let n = 1; n <= 60; n++) {
    const info = `'{"DP": ${n % 3 === 0 ? 5 : 40}}'`
    for (const id of [1, 2 + (n % 2)]) {
      calls.push(`(${id}, '1', ${n}, 'A', 'C', 'snv', 'GENE1', '0/1', ${info})`)
    }
  }
  await backend.run(
    `INSERT INTO variants (case_id, chr, pos, ref, alt, variant_type, gene_symbol, gt_num, info_json)
       VALUES ${calls.join(', ')}`
  )
  await backend.rebuild()
  while (await backend.fill());
  expect(await backend.readable()).not.toBeNull()

  const column_filters = { 'info.DP': { operator: '>=' as const, value: 30 } }
  for (const mode of COMPOUND_HET_MODES) {
    for (const sort_by of [undefined, 'pos']) {
      const filter = { inheritance_modes: [mode], column_filters, sort_by }
      const paged: string[] = []
      let pages = 0
      for (let isLast = false; !isLast; pages++) {
        const paging = { limit: 3, offset: paged.length, _count_needed: false }
        const page = await backend.cohortView({ ...filter, ...paging })
        const label = `${mode}, ${sort_by}, from ${paged.length}`
        if (page.counted === true) expect(page.total_count, label).toBe(40)
        // Also when the page is found in the window, which cannot count.
        const asked = await backend.cohortView({ ...filter, ...paging, _count_needed: true })
        expect(asked.total_count, `${label}, with its total`).toBe(40)
        paged.push(...page.data.map(keyOf))
        isLast = page.data.length < 3
      }
      expect(pages).toBe(14)
      expect(new Set(paged).size).toBe(40)
    }
    // A text filter that has no text yet filters nothing.
    const page = await backend.cohortView({
      inheritance_modes: [mode],
      column_filters: { 'info.DP': { operator: 'like', value: '' } },
      limit: 3,
      _count_needed: true
    })
    expect([page.data.length, page.total_count], mode).toEqual([3, 60])
  }
}

const valuesSql = ({ rows }: TableRows): string =>
  rows
    .map((row) => `(${row.map((v) => (typeof v === 'string' ? `'${v}'` : `${v}`)).join(', ')})`)
    .join(', ')

describe.skipIf(process.env.VARLENS_POSTGRES_ONLY === '1')(
  'compound het with and without the index — SQLite',
  () => {
    let service: DatabaseService
    let backend: Backend

    beforeAll(() => {
      service = new DatabaseService(':memory:')
      const db = service.database
      const rebuild = async (): Promise<void> => service.cohortSummary.rebuild()
      backend = {
        run: async (sql) => db.exec(sql),
        insert: async (tables) => {
          for (const t of tables) {
            if (t.rows.length > 0)
              db.exec(`INSERT INTO ${t.table} (${t.columns}) VALUES ${valuesSql(t)}`)
          }
        },
        rebuild,
        publish: async (caseId) => {
          const session = openImportSummarySession(db, {
            forceRebuild: false,
            rebuild: () => service.cohortSummary.rebuild(),
            onWarning: (message) => expect.unreachable(message)
          })
          session.addCase(caseId)
          session.finish()
        },
        deleteCase: (caseId) =>
          deleteCasesIncrementally(db, [caseId], {
            isCancelled: () => false,
            onProgress: () => undefined,
            summary: openSummaryRemovalForDelete(db, false)
          }),
        previousVersion: async () => {
          const at = 'pos IN (SELECT MIN(pos) FROM cohort_variant_summary)'
          db.exec(`DELETE FROM cohort_variant_summary WHERE ${at}`)
          db.exec(
            variantSummaryInsertSql(` WHERE v.pos NOT IN (SELECT pos FROM cohort_variant_summary)`)
          )
          db.exec(UPDATE_PER_CASE_ANNOTATION_FLAGS_SQL)
        },
        fill: async (variants = VARIANTS_PER_STEP) => {
          const locked = async (work: () => void): Promise<void> => db.transaction(work)()
          return !(
            await fillCompoundHetIndexStep(
              db,
              { alone: variants, child: variants, rows: variants },
              locked
            )
          ).done
        },
        readable: async () => readableCompoundHetIndex(db, COMPOUND_HET_MODES),
        cohortView: (params) => service.cohort.getCohortVariants(params),
        caseView: async (filter) => service.variants.getVariants(filter, 1000, 0).data
      }
      backend.run(
        `INSERT OR REPLACE INTO tags (id, name, color, created_at) VALUES (1, 'm1', '#0', 0), (2, 'm2', '#0', 0), (3, 'm3', '#0', 0)`
      )
    })
    afterAll(() => service.close())

    it(`${SQLITE_COHORTS} random cohorts`, { timeout: 180_000 }, () =>
      compareCohorts(backend, SQLITE_COHORTS)
    )

    it('a search with the index reads no carrier', () => readsNoCarrier(backend))

    it('small pages with a filter on the carrier reach every match', () => pagesReachAll(backend))

    it('notices that the rows of the summary were numbered anew', async () => {
      const db = service.database
      for (const table of ROOT_TABLES) await backend.run(`DELETE FROM ${table}`)
      await backend.insert(tableRows(randomFamilyCohort(3)))
      await backend.rebuild()
      while (await backend.fill());
      expect(await backend.readable()).not.toBeNull()
      // What VACUUM and a change of the password do to a table without an INTEGER PRIMARY KEY.
      db.exec('UPDATE cohort_variant_summary SET rowid = rowid + 100')
      expect(await backend.readable()).toBeNull()
      expect(compoundHetIndexNeedsFill(db)).toBe(true)
      await compareAndFill(backend, randomFamilyCohort(3), 3, 'renumbered')
    })
  }
)

describe.skipIf(!RUN)('compound het with and without the index — PostgreSQL', () => {
  const schema = `vt_het_index_${randomBytes(4).toString('hex')}`
  let pool: Pool
  let client: PoolClient
  let backend: Backend

  beforeAll(async () => {
    // Without JIT, as createPostgresPool.
    pool = new Pool({ connectionString: PG_URL, max: 4, options: '-c jit=off' })
    client = await pool.connect()
    await client.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    await client.query(`SET search_path = "${schema}"`)
    // The base tables behind the views that hide unfinished cases.
    const base = (sql: string): string =>
      sql.replace(/\b(FROM|INTO|UPDATE) (cases|variants)\b/, '$1 $2_all')
    const summary = new PostgresCohortSummaryRepository()
    const cohort = new PostgresCohortRepository(pool, schema)
    const variants = new PostgresVariantReadRepository(pool, schema)
    const locked = async (work: () => Promise<unknown>): Promise<void> => {
      await client.query('BEGIN')
      await lockSummaryForWrite(client, schema)
      await work()
      await client.query('COMMIT')
    }
    backend = {
      run: (sql) => client.query(base(sql)),
      insert: async (tables) => {
        for (const t of tables) {
          if (t.rows.length === 0) continue
          await client.query(base(`INSERT INTO ${t.table} (${t.columns}) VALUES ${valuesSql(t)}`))
        }
      },
      rebuild: () => locked(() => summary.rebuild({ schema, client: client as never })),
      publish: (caseId) =>
        locked(async () => {
          await client.query(`UPDATE cases_all SET import_status = 'ready' WHERE id = ${caseId}`)
          await summary.incrementalAdd({ schema, client: client as never, caseId })
        }),
      deleteCase: (caseId) => new PostgresCaseLifecycleRepository(pool, schema).deleteCase(caseId),
      previousVersion: () => backend.rebuild(),
      fill: async (variants = VARIANTS_PER_STEP) =>
        !(
          await fillPostgresIndexStep(
            { pool, schema },
            { alone: variants, child: variants, rows: variants }
          )
        ).done,
      readable: () => readablePostgresIndex(client, schema, COMPOUND_HET_MODES),
      cohortView: (params) => cohort.queryVariants(params),
      caseView: async (filter) => (await variants.queryVariants(filter, 1000, 0)).data
    }
    await backend.run(
      `INSERT INTO tags (id, name, color, created_at) SELECT id, 'model-' || id, '#000000', 0
         FROM generate_series(1, 3) id ON CONFLICT (id) DO UPDATE SET name = excluded.name`
    )
  }, 120_000)
  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    client.release()
    await pool.end()
  }, 120_000)

  it(`${POSTGRES_COHORTS} random cohorts`, { timeout: 600_000 }, () =>
    compareCohorts(backend, POSTGRES_COHORTS)
  )

  it('a search with the index reads no carrier', () => readsNoCarrier(backend), 60_000)

  it('small pages with a filter on the carrier reach every match', () => pagesReachAll(backend))

  it('fills the index in seconds when the statistics say that it is empty', async () => {
    for (const table of ROOT_TABLES) await backend.run(`DELETE FROM ${table}`)
    await backend.run(
      `INSERT INTO cases (id, name, file_path, file_size, created_at) VALUES (1, 'large', '/l', 0, 0)`
    )
    await backend.run(
      `INSERT INTO variants (case_id, chr, pos, ref, alt, variant_type, gene_symbol, gt_num)
         SELECT 1, '1', n, 'A', 'C', 'snv', 'GENE' || n / 10, '0/1' FROM generate_series(1, 60000) n`
    )
    // The rebuild needs them; without, autovacuum decides how long it takes.
    await client.query('ANALYZE variants_all, cases_all')
    await backend.rebuild()
    // As autovacuum leaves it after a rebuild of the summary.
    await client.query('VACUUM ANALYZE compound_het_carriers')
    await client.query('ANALYZE variants_all, cohort_variant_summary')
    while (await backend.fill(20_000));
    expect(await backend.readable()).not.toBeNull()
  }, 20_000)
})
