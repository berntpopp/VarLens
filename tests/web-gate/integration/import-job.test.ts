/**
 * An import over HTTP runs without its request: real server, real sockets,
 * real event stream, real import worker, PostgreSQL.
 *
 * A held summary write lock keeps an import running for as long as a test
 * needs: the worker has read the file and waits to publish the case.
 */
import type { AddressInfo } from 'node:net'

import type { FastifyInstance } from 'fastify'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'

import { EVENTS_RESYNC_DOM_EVENT } from '../../../src/shared/ipc/domains/jobs'
import type { Job } from '../../../src/shared/types/jobs'
import { PostgresWebAuthService } from '../../../src/web/auth/PostgresWebAuthService'
import { startImportRun } from '../../../src/web/client/import-run'
import { bundleWorker } from '../../utils/bundle-worker'
import { startIsolatedWebSchema, type IsolatedWebSchema } from '../helpers/web-driver'

const PG_URL = process.env.VARLENS_PG_URL ?? ''
const worker = vi.hoisted(() => ({ path: '' }))

vi.mock('../../../src/main/storage/postgres/PostgresImportWorkerClient', async (original) => {
  const actual =
    await original<typeof import('../../../src/main/storage/postgres/PostgresImportWorkerClient')>()
  class PostgresImportWorkerClient extends actual.PostgresImportWorkerClient {
    constructor() {
      super({ workerPathCandidates: [worker.path] })
    }
  }
  return { ...actual, PostgresImportWorkerClient }
})

const VCF = [
  '##fileformat=VCFv4.2',
  '##contig=<ID=chr1,length=248956422>',
  '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
  'chr1\t1000\t.\tA\tG\t50\tPASS\t.\tGT\t0/1',
  'chr1\t2000\t.\tC\tT\t50\tPASS\t.\tGT\t1/1',
  ''
].join('\n')
const FILE_NAME = 'Mustermann.vcf'
const BUILD = { genomeBuild: 'GRCh38' }

interface Status {
  state: string
  result?: { caseId: number; variantCount?: number; totalVariants?: number; files?: object[] }
  error?: { code: string; message: string; userMessage: string }
}
interface StreamEvent {
  id: string
  type: string
  data: { runId?: string } & Record<string, unknown>
}

let isolated: IsolatedWebSchema
let app: FastifyInstance
let base = ''
let pool: Pool
let lock: PoolClient | null = null

async function boot(): Promise<void> {
  const { buildApp } = await import('../../../src/web/server')
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
}

/** From here on an import cannot publish its case. */
async function blockImports(): Promise<void> {
  lock = await pool.connect()
  await lock.query('BEGIN')
  await lock.query(
    `SELECT pg_advisory_xact_lock(hashtext($1), hashtext('varlens-summary-publish'))`,
    [isolated.schema]
  )
}
async function unblockImports(): Promise<void> {
  await lock?.query('ROLLBACK')
  lock?.release()
  lock = null
}

class User {
  private cookie = ''
  constructor(readonly name: string) {}

  static async create(name: string, role: 'analyst' | 'admin' = 'analyst'): Promise<User> {
    const auth = new PostgresWebAuthService({ pool, schema: isolated.schema })
    const user = new User(name)
    const [temporary, active] = [`${name}-temporary-2026`, `${name}-active-password-2026`]
    await auth.createUser(name, name, temporary, 'setup', role)
    await user.call('auth', 'login', name, temporary)
    await user.call('auth', 'changePassword', temporary, active)
    await user.call('cases', 'list')
    return user
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const response = await fetch(`${base}/api/${path}`, {
      ...init,
      headers: { origin: base, cookie: this.cookie, ...init.headers }
    })
    const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0])
    if (cookies.length > 0) this.cookie = cookies.join('; ')
    return response
  }

  async raw(domain: string, method: string, ...args: unknown[]) {
    const response = await this.request(`${domain}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ args })
    })
    const text = await response.text()
    return { status: response.status, body: text === '' ? undefined : JSON.parse(text) }
  }

  async call<T = unknown>(domain: string, method: string, ...args: unknown[]): Promise<T> {
    const { status, body } = await this.raw(domain, method, ...args)
    expect(status, JSON.stringify(body)).toBe(200)
    return body as T
  }

  async upload(content = VCF): Promise<string> {
    const response = await this.request('import/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-varlens-file-name': FILE_NAME },
      body: content
    })
    return ((await response.json()) as { ref: string }).ref
  }

  async discard(ref: string): Promise<number> {
    const path = `import/upload?ref=${encodeURIComponent(ref)}`
    return (await this.request(path, { method: 'DELETE' })).status
  }

  status(runId: string): Promise<Status> {
    return this.call<Status>('import', 'status', runId)
  }

  async settled(runId: string): Promise<Status> {
    return await vi.waitFor(
      async () => {
        const status = await this.status(runId)
        expect(status.state).not.toBe('running')
        return status
      },
      { timeout: 20_000, interval: 50 }
    )
  }

  /** What an EventSource does with one connection. */
  async stream(lastEventId?: string): Promise<{ events: StreamEvent[]; close: () => void }> {
    const abort = new AbortController()
    const response = await this.request('events', {
      signal: abort.signal,
      headers: lastEventId === undefined ? {} : { 'last-event-id': lastEventId }
    })
    expect(response.status).toBe(200)
    const events: StreamEvent[] = []
    void (async () => {
      const decoder = new TextDecoder()
      let buffered = ''
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true })
        const blocks = buffered.split('\n\n')
        buffered = blocks.pop() ?? ''
        for (const block of blocks) {
          const field = (name: string): string =>
            new RegExp(`^${name}: (.*)$`, 'm').exec(block)?.[1] ?? ''
          if (field('event') === '') continue
          events.push({
            id: field('id'),
            type: field('event'),
            data: JSON.parse(field('data')) as StreamEvent['data']
          })
        }
      }
    })().catch(() => undefined)
    return { events, close: () => abort.abort() }
  }
}

let counter = 0
const nextRunId = (): string => `run-${++counter}`

async function auditRows(user: User, key: string): Promise<object[]> {
  const { rows } = await pool.query<{ new_value: string | object }>(
    `SELECT new_value FROM varlens_audit.audit_log
      WHERE project_schema = $1 AND entity_key = $2 AND user_name = $3 ORDER BY id`,
    [isolated.schema, key, user.name]
  )
  return rows.map(({ new_value: value }) =>
    typeof value === 'string' ? (JSON.parse(value) as object) : value
  )
}

async function caseNames(): Promise<string[]> {
  const { rows } = await pool.query<{ name: string }>(
    `SELECT name FROM "${isolated.schema}".cases ORDER BY id`
  )
  return rows.map((row) => row.name)
}

const waitUntilRunning = (user: User): Promise<Job> =>
  vi.waitFor(async () => {
    const [job] = (await user.call<Job[]>('jobs', 'list')).filter((j) => j.status === 'running')
    expect(job).toBeDefined()
    return job
  })

describe.skipIf(PG_URL === '')('imports without a held request (web/Postgres)', () => {
  beforeAll(async () => {
    worker.path = await bundleWorker('src/main/workers/postgres-import-worker.ts')
    vi.stubEnv('VARLENS_LOG_LEVEL', 'silent')
    vi.stubEnv('VARLENS_AUTH_LOGIN_RATE_LIMIT_MAX', '100')
    isolated = await startIsolatedWebSchema('import_job')
    pool = new Pool({ connectionString: PG_URL, max: 4 })
    await boot()
  }, 60_000)

  beforeEach(blockImports)
  afterEach(unblockImports)

  afterAll(async () => {
    await app?.close()
    await pool?.end()
    await isolated?.close()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  test('the call is answered while the import runs; the result comes by event and by status', async () => {
    const alice = await User.create('alice')
    const { events, close } = await alice.stream()
    const ref = await alice.upload()
    const runId = nextRunId()

    expect(await alice.call('import', 'start', ref, 'Case 1', BUILD, runId)).toEqual({
      accepted: true,
      runId
    })
    // A page that was reloaded sees the import among the background tasks.
    const job = await waitUntilRunning(alice)
    expect(job).toMatchObject({ kind: 'import_single', params: { caseName: 'Case 1' } })
    expect(await alice.status(runId)).toEqual({ state: 'running' })
    // The file belongs to the import until it ends.
    expect(await alice.discard(ref)).toBe(409)
    // Another import is refused, not queued.
    expect(await alice.raw('import', 'start', ref, 'Case 2', BUILD, nextRunId())).toMatchObject({
      status: 409,
      body: { code: 'CONFLICT' }
    })
    expect(await caseNames()).toEqual([])

    await unblockImports()
    const { state, result } = await alice.settled(runId)
    expect(state).toBe('completed')
    expect(result).toMatchObject({ caseId: expect.any(Number), variantCount: 2 })
    expect(await caseNames()).toEqual(['Case 1'])
    expect(await alice.discard(ref)).toBe(204)
    expect(await alice.call('jobs', 'get', job.id)).toMatchObject({ status: 'completed' })

    await vi.waitFor(() => expect(events.map((e) => e.type)).toContain('import:complete'))
    const ends = events.filter((event) => event.data?.runId === runId)
    expect(ends).toEqual([
      { id: expect.any(String), type: 'import:complete', data: { ...result, runId } }
    ])
    expect(await auditRows(alice, 'import:start')).toEqual([
      { success: true, method: 'import:start', case_id: result?.caseId }
    ])
    close()
  }, 60_000)

  test('a client that loses the stream gets the result once, by replay or by asking', async () => {
    const user = await User.create('reconnects')
    vi.stubGlobal('window', new EventTarget())
    const listeners = new Map<string, Set<(payload: unknown) => void>>()
    const results: unknown[] = []
    const invoke = vi.fn((domain: string, method: string, args: unknown[]) =>
      user.call(domain, method, ...args)
    )
    const start = async (caseName: string): Promise<Promise<unknown>> => {
      const runId = nextRunId()
      const args = [await user.upload(), caseName, BUILD, runId]
      return startImportRun(
        { domain: 'import', method: 'start', args, runId },
        {
          invoke,
          subscribe: (type, callback) => {
            const set = listeners.get(type) ?? new Set()
            listeners.set(type, set.add(callback as (payload: unknown) => void))
            return () => set.delete(callback as (payload: unknown) => void)
          }
        }
      ).then((result) => results.push(result))
    }
    const deliver = (events: StreamEvent[]): void => {
      for (const { type, data } of events) {
        if (type === 'events:resync') window.dispatchEvent(new Event(EVENTS_RESYNC_DOM_EVENT))
        listeners.get(type)?.forEach((listener) => listener(data))
      }
    }

    // The stream breaks while the import runs, and the browser reconnects after it ended.
    const before = await user.stream()
    const first = start('Reconnect 1')
    await vi.waitFor(() => expect(before.events.at(-1)?.type).toBe('jobs:changed'))
    const lastEventId = before.events.at(-1)!.id
    before.close()
    await unblockImports()
    await vi.waitFor(async () => expect(await caseNames()).toContain('Reconnect 1'))
    await waitUntilIdle(user)
    const after = await user.stream(lastEventId)
    await vi.waitFor(() =>
      expect(after.events.map((event) => event.type)).toContain('import:complete')
    )
    // The same events twice, as from a second connection.
    deliver(after.events)
    deliver(after.events)
    await first
    expect(results).toEqual([expect.objectContaining({ variantCount: 2 })])
    expect(invoke.mock.calls.filter(([, method]) => method === 'status')).toEqual([])
    after.close()

    // Nothing can be replayed (another server process): the client asks instead.
    const second = start('Reconnect 2')
    await vi.waitFor(async () => expect(await caseNames()).toContain('Reconnect 2'))
    await waitUntilIdle(user)
    const gap = await user.stream('other-boot.7')
    await vi.waitFor(() => expect(gap.events[0]?.type).toBe('events:resync'))
    deliver(gap.events)
    await second
    expect(results).toHaveLength(2)
    expect(results[1]).toMatchObject({ variantCount: 2 })
    gap.close()
  }, 60_000)

  test('another user can neither read nor cancel it, an admin can do both', async () => {
    const [owner, other, admin] = [
      await User.create('owner'),
      await User.create('other'),
      await User.create('chief', 'admin')
    ]
    const others = await other.stream()
    const runId = nextRunId()
    await owner.call('import', 'start', await owner.upload(), 'Private case', BUILD, runId)
    await waitUntilRunning(owner)

    expect(await other.status(runId)).toEqual({ state: 'unknown' })
    expect(await other.call('jobs', 'list')).toEqual([])
    expect((await other.raw('import', 'cancel')).status).toBe(403)
    expect(await owner.status(runId)).toEqual({ state: 'running' })

    expect(await admin.status(runId)).toEqual({ state: 'running' })
    await admin.call('import', 'cancel')
    const cancelled = await owner.settled(runId)
    expect(cancelled).toMatchObject({ state: 'completed', result: { caseId: 0, variantCount: 0 } })
    expect(await caseNames()).not.toContain('Private case')
    expect((await owner.call<Job[]>('jobs', 'list'))[0]).toMatchObject({ status: 'cancelled' })
    expect(await auditRows(owner, 'import:start')).toEqual([
      { success: false, method: 'import:start', outcome: 'cancelled' }
    ])
    expect(others.events.filter(({ type }) => /^(import|jobs):/.test(type))).toEqual([])
    others.close()
  }, 60_000)

  test('a failure is the outcome of the run, without server paths or file names', async () => {
    const user = await User.create('fails')
    await unblockImports()
    const { events, close } = await user.stream()
    const runId = nextRunId()
    const broken = await user.upload('this is not a VCF\n')
    await user.call('import', 'start', broken, 'Broken case', BUILD, runId)

    const { state, error } = await user.settled(runId)
    expect(state).toBe('failed')
    expect(error).toMatchObject({ code: expect.any(String), userMessage: expect.any(String) })
    await vi.waitFor(() =>
      expect(events.find(({ type }) => type === 'import:failed')?.data).toEqual({ runId, error })
    )
    const sent = JSON.stringify([error, events])
    expect(sent).not.toContain(isolated.recoveryDir)
    expect(sent).not.toContain('Mustermann')
    expect(await auditRows(user, 'import:start')).toEqual([
      { success: false, method: 'import:start', outcome: 'failed' }
    ])
    close()
  }, 60_000)

  test('the same start call delivered twice is one import', async () => {
    const user = await User.create('twice')
    const runId = nextRunId()
    const ref = await user.upload()
    const start = (): Promise<unknown> =>
      user.call('import', 'start', ref, 'Delivered twice', BUILD, runId)

    expect(await Promise.all([start(), start()])).toEqual([
      { accepted: true, runId },
      { accepted: true, runId }
    ])
    await unblockImports()
    expect((await user.settled(runId)).state).toBe('completed')
    // Also when the second one arrives late.
    expect(await start()).toEqual({ accepted: true, runId })
    expect((await caseNames()).filter((name) => name === 'Delivered twice')).toHaveLength(1)
    expect(await user.call<Job[]>('jobs', 'list')).toHaveLength(1)
    expect(await auditRows(user, 'import:start')).toHaveLength(1)
  }, 60_000)

  test('several files as one case, one of them unusable', async () => {
    const user = await User.create('multi')
    const files = [await user.upload(), await user.upload('no VCF\n')].map((filePath) => ({
      filePath,
      variantType: 'snv',
      caller: null,
      annotationFormat: null
    }))
    const runId = nextRunId()
    const options = { ...BUILD, selectedSample: 'S1' }
    const args = ['Multi case', files, options, undefined, runId]
    expect(await user.call('import', 'startMultiFile', ...args)).toEqual({ accepted: true, runId })
    expect(await user.status(runId)).toEqual({ state: 'running' })

    await unblockImports()
    const { result } = await user.settled(runId)
    expect(result).toMatchObject({
      totalVariants: 2,
      files: [
        { filePath: files[0].filePath, variantCount: 2 },
        { filePath: files[1].filePath, variantCount: 0, error: expect.any(String) }
      ]
    })
    expect(JSON.stringify(result)).not.toContain(isolated.recoveryDir)
    expect(await auditRows(user, 'import:startMultiFile')).toEqual([
      {
        success: true,
        method: 'import:startMultiFile',
        outcome: 'partial',
        case_id: result?.caseId
      }
    ])
  }, 60_000)

  test('a user who is locked out no longer reads the run; the import is finished and audited', async () => {
    const [user, admin] = [await User.create('leaves'), await User.create('boss', 'admin')]
    const runId = nextRunId()
    await user.call('import', 'start', await user.upload(), 'Last case', BUILD, runId)
    await waitUntilRunning(user)
    await admin.call('auth', 'deactivateUser', 'leaves')
    expect((await user.raw('import', 'status', runId)).status).toBe(401)

    await unblockImports()
    expect((await admin.settled(runId)).state).toBe('completed')
    expect(await caseNames()).toContain('Last case')
    expect(await auditRows(user, 'import:start')).toMatchObject([{ success: true }])
  }, 60_000)

  test('a restart ends the import, audits it, and tells the waiting client', async () => {
    const user = await User.create('restarts')
    const runId = nextRunId()
    const args = [await user.upload(), 'Interrupted case', BUILD, runId]
    const outcome = startImportRun(
      { domain: 'import', method: 'start', args, runId },
      {
        invoke: (domain, method, callArgs) => user.call(domain, method, ...callArgs),
        subscribe: () => () => undefined,
        pollMs: 1000
      }
    )
    await waitUntilRunning(user)

    const closing = Date.now()
    await app.close()
    expect(Date.now() - closing).toBeLessThan(4000)
    expect(await auditRows(user, 'import:start')).toEqual([
      { success: false, method: 'import:start', outcome: 'cancelled' }
    ])

    // A new process: nothing in memory is left.
    vi.resetModules()
    await boot()
    await expect(outcome).resolves.toMatchObject({
      userMessage: expect.stringMatching(/interrupted by a restart.*Check the case list/)
    })
    expect(await caseNames()).not.toContain('Interrupted case')
  }, 60_000)
})

async function waitUntilIdle(user: User): Promise<void> {
  await vi.waitFor(async () => {
    const jobs = await user.call<Job[]>('jobs', 'list')
    expect(jobs.filter((job) => job.status === 'running')).toEqual([])
  })
}
