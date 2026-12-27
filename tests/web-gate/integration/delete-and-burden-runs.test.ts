/**
 * Deleting cases and gene-burden analyses over HTTP run without their request:
 * real server, real sockets, real event stream, PostgreSQL.
 *
 * A lock held by the test keeps the work running for as long as it needs.
 */
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { EVENTS_RESYNC_DOM_EVENT } from '../../../src/shared/ipc/domains/jobs'
import type { Job } from '../../../src/shared/types/jobs'
import { resumeAssociation, startRun } from '../../../src/web/client/web-run'
import { startIsolatedWebSchema, type IsolatedWebSchema } from '../helpers/web-driver'
import { eventually, listen, WebUser, type ListeningServer } from '../helpers/web-user'

const PG_URL = process.env.VARLENS_PG_URL ?? ''

interface Status {
  state: string
  result?: Record<string, unknown>
  error?: Record<string, unknown>
}

let isolated: IsolatedWebSchema
let pool: Pool
const server = {} as ListeningServer
let runCounter = 0
const nextRunId = (): string => `run-${++runCounter}`

const boot = async (): Promise<unknown> =>
  Object.assign(server, { pool, schema: isolated.schema }, await listen())

/** Runs `sql` in a transaction that keeps its locks until the returned function is called. */
async function hold(sql: string): Promise<() => Promise<void>> {
  const client = await pool.connect()
  await client.query('BEGIN')
  await client.query(sql)
  return async () => {
    await client.query('ROLLBACK')
    client.release()
  }
}
const holdCase = (id: number): Promise<() => Promise<void>> =>
  hold(`SELECT 1 FROM "${isolated.schema}".cases_all WHERE id = ${id} FOR UPDATE`)
const holdVariants = (): Promise<() => Promise<void>> =>
  hold(`LOCK TABLE "${isolated.schema}".variants_all IN ACCESS EXCLUSIVE MODE`)

/** A case with one variant per gene. */
async function seedCase(name: string, genes: string[] = ['GENE1']): Promise<number> {
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO "${isolated.schema}".cases (name, file_path, file_size, created_at, variant_count)
     VALUES ($1, '/tmp/seed.vcf', 0, 0, $2) RETURNING id`,
    [name, genes.length]
  )
  const id = Number(inserted.rows[0].id)
  await pool.query(
    `INSERT INTO "${isolated.schema}".variants
       (case_id, chr, pos, ref, alt, variant_type, gt_num, gene_symbol)
     SELECT $1, '1', 1000 + n, 'A', 'T', 'snv', '0/1', gene
       FROM unnest($2::text[]) WITH ORDINALITY AS listed(gene, n)`,
    [id, genes]
  )
  return id
}

async function storedCases(ids: number[]): Promise<number[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM "${isolated.schema}".cases_all WHERE id = ANY($1) ORDER BY id`,
    [ids]
  )
  return rows.map((row) => Number(row.id))
}

async function auditRows(user: WebUser, key: string): Promise<unknown[]> {
  const { rows } = await pool.query<{ new_value: string }>(
    `SELECT new_value FROM varlens_audit.audit_log
      WHERE project_schema = $1 AND entity_key = $2 AND user_name = $3 ORDER BY id`,
    [isolated.schema, key, user.name]
  )
  return rows.map(({ new_value: value }) => JSON.parse(value) as unknown)
}

const burden = (groupA: number[], groupB: number[]): object => ({
  groupA_ids: groupA,
  groupB_ids: groupB,
  primary_test: 'fisher',
  weight_scheme: 'uniform',
  covariates: [],
  filters: {},
  max_threads: 1
})

function settled(
  user: WebUser,
  [domain, method]: [string, string],
  runId: string
): Promise<Status> {
  return eventually(async () => {
    const status = await user.call<Status>(domain, method, runId)
    expect(status.state).not.toBe('running')
    return status
  })
}
const depsOf = (user: WebUser): Parameters<typeof resumeAssociation>[1] => ({
  invoke: (domain, method, args) => user.call(domain, method, ...args),
  subscribe: () => () => undefined,
  pollMs: 50
})
const DELETE_STATUS: [string, string] = ['cases', 'statusOfDelete']
const BURDEN_STATUS: [string, string] = ['cohort', 'associationStatus']

describe.skipIf(PG_URL === '')('deletions and analyses without a held request', () => {
  beforeAll(async () => {
    vi.stubEnv('VARLENS_LOG_LEVEL', 'silent')
    vi.stubEnv('VARLENS_AUTH_LOGIN_RATE_LIMIT_MAX', '100')
    vi.stubGlobal('window', new EventTarget())
    isolated = await startIsolatedWebSchema('delete_burden_runs')
    pool = new Pool({ connectionString: PG_URL, max: 4 })
    await boot()
  }, 60_000)

  afterAll(async () => {
    await server.app?.close()
    await pool?.end()
    await isolated?.close()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  test('a deletion is answered while it runs; the count comes by event and by status', async () => {
    const [user, other] = [
      await WebUser.create(server, 'deletes'),
      await WebUser.create(server, 'other')
    ]
    const [mine, others] = [await user.stream(), await other.stream()]
    const ids = [await seedCase('Delete 1'), await seedCase('Delete 2')]
    const release = await holdCase(ids[1])
    const runId = nextRunId()
    const accepted = { accepted: true, runId }
    try {
      expect(await user.call('cases', 'deleteBatch', ids, runId)).toEqual(accepted)
      expect(await user.call(...DELETE_STATUS, runId)).toEqual({ state: 'running' })
      // Delivered twice: still one deletion. Another one is refused, not queued.
      expect(await user.call('cases', 'deleteBatch', ids, runId)).toEqual(accepted)
      expect((await user.raw('cases', 'deleteBatch', ids, nextRunId())).status).toBe(409)
      expect(await other.call(...DELETE_STATUS, runId)).toEqual({ state: 'unknown' })
      const [job] = await user.call<Job[]>('jobs', 'list')
      expect(job).toMatchObject({ kind: 'case_delete', status: 'running' })
    } finally {
      await release()
    }

    const result = { deleted: 2, cancelled: false }
    expect(await settled(user, DELETE_STATUS, runId)).toEqual({ state: 'completed', result })
    expect(await storedCases(ids)).toEqual([])
    const ends = await eventually(() => {
      const found = mine.events.filter((event) => event.data?.runId === runId)
      expect(found).not.toEqual([])
      return found
    })
    expect(ends.map(({ type, data }) => [type, data])).toEqual([
      ['cases:deleteComplete', { ...result, runId }]
    ])
    expect(others.events.filter((event) => event.data?.runId === runId)).toEqual([])
    mine.close()
    others.close()
  }, 60_000)

  test('a repeat of a finished single deletion is not "case not found"', async () => {
    const user = await WebUser.create(server, 'repeats')
    const id = await seedCase('Delete once')
    const runId = nextRunId()
    const start = (): Promise<unknown> => user.call('cases', 'delete', id, runId)
    expect(await start()).toEqual({ accepted: true, runId })
    expect((await settled(user, DELETE_STATUS, runId)).state).toBe('completed')
    expect(await start()).toEqual({ accepted: true, runId })
    expect((await user.raw('cases', 'delete', id, nextRunId())).status).toBe(404)
  }, 60_000)

  test('a deletion that fails half-way says so, and what was deleted stays deleted', async () => {
    const user = await WebUser.create(server, 'half')
    const ids = [await seedCase('Goes'), await seedCase('Stays')]
    const refuse = `"${isolated.schema}".refuse_delete`
    await pool.query(
      `CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'secret detail'; END $$`
    )
    await pool.query(
      `CREATE TRIGGER refuse_delete BEFORE UPDATE ON "${isolated.schema}".cases_all
         FOR EACH ROW WHEN (OLD.id = ${ids[1]}) EXECUTE FUNCTION ${refuse}()`
    )
    const runId = nextRunId()
    await user.call('cases', 'deleteBatch', ids, runId)
    const { state, error } = await settled(user, DELETE_STATUS, runId)
    await pool.query(`DROP FUNCTION ${refuse}() CASCADE`)
    expect(state).toBe('failed')
    expect(error).toMatchObject({ code: 'UNKNOWN', message: 'internal server error' })
    expect(JSON.stringify(error)).not.toContain('secret detail')
    expect(await storedCases(ids)).toEqual([ids[1]])
  }, 60_000)

  test('an analysis is answered while it runs; its result is read by a call, not sent as an event', async () => {
    const [user, other] = [
      await WebUser.create(server, 'analyses'),
      await WebUser.create(server, 'watcher')
    ]
    const { events, close } = await user.stream()
    const config = burden(
      [await seedCase('A1'), await seedCase('A2')],
      [await seedCase('B1', ['GENE2']), await seedCase('B2', ['GENE2'])]
    )
    const release = await holdVariants()
    const runId = nextRunId()
    try {
      const accepted = { accepted: true, runId }
      expect(await user.call('cohort', 'runAssociation', config, runId)).toEqual(accepted)
      expect(await user.call('cohort', 'runAssociation', config, runId)).toEqual(accepted)
      expect(await user.call(...BURDEN_STATUS, runId)).toEqual({ state: 'running' })
      expect(await other.call(...BURDEN_STATUS, runId)).toEqual({ state: 'unknown' })
      expect(await user.raw('cohort', 'runAssociation', config, nextRunId())).toMatchObject({
        status: 409,
        body: { details: { error: 'association-running' } }
      })
      // Its end is what gets audited.
      expect(await auditRows(user, 'cohort:runAssociation')).toEqual([])
    } finally {
      await release()
    }

    const { state, result } = await settled(user, BURDEN_STATUS, runId)
    expect(state).toBe('completed')
    expect(
      (result?.results as object[]).map((r) => (r as { gene_symbol: string }).gene_symbol)
    ).toEqual(['GENE1', 'GENE2'])
    await eventually(() =>
      expect(events.find(({ type }) => type === 'cohort:associationComplete')?.data).toEqual({
        runId
      })
    )
    expect(JSON.stringify(events)).not.toContain('GENE1')
    expect(await auditRows(user, 'cohort:runAssociation')).toEqual([
      { success: true, method: 'cohort:runAssociation' }
    ])
    close()
  }, 60_000)

  test('cancel ends a running analysis and leaves other work alone', async () => {
    const user = await WebUser.create(server, 'cancels')
    const config = burden([await seedCase('C1')], [await seedCase('C2')])
    const release = await holdVariants()
    const runId = nextRunId()
    try {
      await user.call('cohort', 'runAssociation', config, runId)
      await user.call('cohort', 'cancelAssociation')
    } finally {
      await release()
    }
    expect(await settled(user, BURDEN_STATUS, runId)).toMatchObject({
      state: 'completed',
      result: { results: [], warnings: ['Analysis cancelled'] }
    })
    expect(await auditRows(user, 'cohort:runAssociation')).toEqual([
      { success: false, method: 'cohort:runAssociation', outcome: 'cancelled' }
    ])
    // Nothing worth finding again.
    const onFound = vi.fn()
    expect(await resumeAssociation(onFound, depsOf(user))).toBeNull()
    expect(onFound).not.toHaveBeenCalled()
  }, 60_000)

  test('a new page finds the running analysis with its settings, and the finished one', async () => {
    const [user, other] = [
      await WebUser.create(server, 'reloads'),
      await WebUser.create(server, 'stranger')
    ]
    const config = burden([await seedCase('N1')], [await seedCase('N2', ['GENE2'])])
    const onFound = vi.fn()
    expect(await resumeAssociation(onFound, depsOf(user))).toBeNull()

    const release = await holdVariants()
    const runId = nextRunId()
    let pages: Promise<unknown>[]
    try {
      await user.call('cohort', 'runAssociation', config, runId)
      // Two tabs at once.
      pages = [1, 2].map(() => resumeAssociation(onFound, depsOf(user)))
      await eventually(() => expect(onFound).toHaveBeenCalledTimes(2))
      expect(onFound).toHaveBeenLastCalledWith({ config, progress: { completed: 0, total: 0 } })
      expect(await other.call('cohort', 'associationStatus')).toEqual({ state: 'unknown' })
      expect((await user.call<Status>(...BURDEN_STATUS, runId)).state).toBe('running')
    } finally {
      await release()
    }
    const { result } = await settled(user, BURDEN_STATUS, runId)
    expect(result?.results).toHaveLength(2)
    expect(await Promise.all(pages)).toEqual([result, result])

    // Finished: the state and the settings, but not the large result, before it is asked for.
    expect(await user.call('cohort', 'associationStatus')).toEqual({
      state: 'completed',
      runId,
      details: { config, progress: { completed: 2, total: 2 }, cancelled: false }
    })
    expect(await resumeAssociation(onFound, depsOf(user))).toEqual(result)
  }, 60_000)

  test('a client that lost the stream asks for the result; after a restart it is told', async () => {
    const user = await WebUser.create(server, 'restarts')
    const config = burden([await seedCase('R1')], [await seedCase('R2', ['GENE2'])])
    const run = (pollMs: number): Promise<unknown> => {
      const runId = nextRunId()
      return startRun(
        { kind: 'association', method: 'runAssociation', args: [config, runId], runId },
        {
          invoke: (domain, method, args) => user.call(domain, method, ...args),
          subscribe: () => () => undefined,
          pollMs
        }
      )
    }
    const running = async (): Promise<boolean> =>
      (await user.raw('cohort', 'runAssociation', config, nextRunId())).status === 409

    let release = await holdVariants()
    const reconnected = run(60_000)
    await eventually(async () => expect(await running()).toBe(true))
    await release()
    await eventually(async () => {
      window.dispatchEvent(new Event(EVENTS_RESYNC_DOM_EVENT))
      expect(await Promise.race([reconnected, Promise.resolve(null)])).not.toBeNull()
    })
    expect(await reconnected).toMatchObject({ results: [{}, {}] })

    release = await holdVariants()
    const interrupted = run(500)
    await eventually(async () => expect(await running()).toBe(true))
    const closing = server.app.close()
    await release()
    await closing
    vi.resetModules()
    await boot()
    await expect(interrupted).resolves.toMatchObject({
      userMessage: expect.stringMatching(/interrupted by a restart.*Run the analysis again/)
    })
  }, 60_000)
})
