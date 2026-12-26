/**
 * `batch-import:start` over HTTP is a job, not a held request.
 *
 * Before: the request stayed open until the last file of the batch was
 * imported and returned the result as its body. A proxy timeout cut it, and
 * so did a browser reload; the batch kept running but its result was lost.
 *
 * After: the start call answers as soon as the batch is accepted, with the
 * job id. The result is published as `batch-import:complete` (failure:
 * `batch-import:failed`) and stays readable through `batch-import:status`.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { jobRunner } from '../../src/main/services/jobs/runner'
import { buildDispatcher } from '../../src/web/server/dispatcher'
import { AppMetrics } from '../../src/web/server/metrics'
import { DISPATCHER_SECURITY_MAP } from '../../src/web/server/security/operation-security-map'
import { stageExistingFileUpload } from '../../src/web/server/routes/upload-staging'
import { WebRuns } from '../../src/web/server/web-runs'
import { makeDeps } from './helpers/dispatcher-adapters'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const IMPORTED = { caseId: 12, variantCount: 4, skipped: 0, errors: [], elapsed: 15 }
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
const alice = { log, session: { user: { id: 7, username: 'alice', role: 'analyst' } } }
const bob = { log, session: { user: { id: 8, username: 'bob', role: 'analyst' } } }
const root = { log, session: { user: { id: 1, username: 'root', role: 'admin' } } }

describe('batch-import:start as a job', () => {
  let tempDir: string
  let prevNodeEnv: string | undefined
  let prevRecoveryDir: string | undefined
  let runCounter = 0
  const nextRunId = (): string => `job-run-${Date.now()}-${runCounter++}`

  beforeEach(async () => {
    prevNodeEnv = process.env.NODE_ENV
    prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-batch-job-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
  })

  afterEach(async () => {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
    if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
    else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
    await rm(tempDir, { recursive: true, force: true })
  })

  async function setup(): Promise<{
    start: (request: unknown, runId: string) => Promise<unknown>
    status: (request: unknown, runId: string) => Promise<{ state: string; [key: string]: unknown }>
    gate: Deferred<typeof IMPORTED>
    deps: ReturnType<typeof makeDeps>['deps']
    reply: ReturnType<typeof makeDeps>['reply']
    uploadRef: string
    importSingleFile: ReturnType<typeof makeDeps>['importSingleFile']
  }> {
    const sourcePath = join(tempDir, 'Case J.json')
    await writeFile(sourcePath, '{}')
    const upload = await stageExistingFileUpload({
      userId: 7,
      originalName: 'Case J.json',
      sourcePath
    })
    const { deps, importSingleFile, reply } = makeDeps()
    const gate = deferred<typeof IMPORTED>()
    importSingleFile.mockImplementationOnce(() => gate.promise)
    const { overrides } = buildDispatcher(deps)
    const call = (key: string, args: unknown[], request: unknown): Promise<unknown> =>
      Promise.resolve(
        (overrides[key].handle as (...a: unknown[]) => unknown)(args, request, reply, deps)
      )
    return {
      start: (request, runId) =>
        call('batch-import:start', [[upload.ref], 'skip', undefined, runId], request),
      status: (request, runId) =>
        call('batch-import:status', [runId], request) as Promise<{ state: string }>,
      gate,
      deps,
      reply,
      uploadRef: upload.ref,
      importSingleFile
    }
  }

  const settledStatus = async (
    status: (request: unknown, runId: string) => Promise<{ state: string; [key: string]: unknown }>,
    runId: string
  ): Promise<{ state: string; [key: string]: unknown }> => {
    for (let attempt = 0; attempt < 2000; attempt++) {
      const current = await status(alice, runId)
      if (current.state !== 'running') return current
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error('run did not settle')
  }

  test('answers with the job id while the import is still running', async () => {
    const { start, status, gate, deps, reply } = await setup()
    const runId = nextRunId()

    // The import cannot finish before the gate opens, yet the call returns.
    const accepted = (await start(alice, runId)) as { accepted: boolean; jobId: string }
    expect(accepted).toEqual({ accepted: true, jobId: expect.any(String), runId })
    expect(reply.code).not.toHaveBeenCalled()
    expect(jobRunner.get(accepted.jobId)).toMatchObject({ kind: 'import_batch' })
    expect(await status(alice, runId)).toEqual({ state: 'running', jobId: accepted.jobId })
    expect(deps.events.publish).not.toHaveBeenCalledWith(
      7,
      'batch-import:complete',
      expect.anything()
    )

    gate.resolve(IMPORTED)
    const done = await settledStatus(status, runId)
    expect(done).toMatchObject({
      state: 'completed',
      jobId: accepted.jobId,
      result: { succeeded: 1, failed: 0, skipped: 0, cancelled: false }
    })
    // The completion event carries the same result, tagged with the run id.
    expect(deps.events.publish).toHaveBeenCalledWith(7, 'batch-import:complete', {
      ...(done.result as object),
      runId
    })
    // Everybody else is only told that there is a case to list.
    expect(vi.mocked(deps.events.publishHint).mock.calls).toEqual([
      ['case-metadata:changed', { caseId: 12, kind: 'stored' }, { caseId: null, kind: 'any' }]
    ])
    expect(jobRunner.get(accepted.jobId)).toMatchObject({ status: 'completed' })
  })

  test('the result survives a reload: status is owner-scoped and readable afterwards', async () => {
    const { start, status, gate } = await setup()
    const runId = nextRunId()
    await start(alice, runId)

    // Another analyst cannot tell the run exists; an admin can follow it.
    expect(await status(bob, runId)).toEqual({ state: 'unknown' })
    expect((await status(root, runId)).state).toBe('running')

    gate.resolve(IMPORTED)
    await settledStatus(status, runId)
    // A fresh page (no promise, no event listener) asks again and gets it.
    expect(await status(alice, runId)).toMatchObject({
      state: 'completed',
      result: { succeeded: 1 }
    })
    expect(await status(bob, runId)).toEqual({ state: 'unknown' })
    expect(await status(alice, 'never-started')).toEqual({ state: 'unknown' })
  })

  test('imports each chosen sample of an uploaded JSON file under its own case name', async () => {
    const { deps, importSingleFile, reply } = makeDeps()
    const sourcePath = join(tempDir, 'family.json')
    await writeFile(sourcePath, '{"metadata":{},"samples":{"S1":{"variants":[]},"S2":{}}}')
    const { ref } = await stageExistingFileUpload({
      userId: 7,
      originalName: 'family.json',
      sourcePath
    })
    const { overrides } = buildDispatcher(deps)
    const call = (key: string, args: unknown[]): Promise<unknown> =>
      Promise.resolve(
        (overrides[key].handle as (...a: unknown[]) => unknown)(args, alice, reply, deps)
      )

    expect(await call('batch-import:checkDuplicates', [[ref], undefined, true])).toMatchObject({
      files: [{ filePath: ref, samples: [{ name: 'S1' }, { name: 'S2' }] }]
    })
    const choice = (sample: string, caseName: string): unknown => ({
      filePath: ref,
      sample,
      caseName
    })
    const start = (runId: string, samples: unknown[]): Promise<unknown> =>
      call('batch-import:start', [[ref], 'skip', undefined, runId, 'GRCh38', { samples }])

    expect(await start(nextRunId(), [choice('S1', ' ')])).toMatchObject({
      error: 'invalid-options'
    })
    const runId = nextRunId()
    await start(runId, [choice('S1', 'Mother'), choice('S2', 'Case A')])
    const done = await settledStatus(
      (_request, id) => call('batch-import:status', [id]) as Promise<{ state: string }>,
      runId
    )
    // "Case A" exists: the sample is a duplicate like a file would be.
    expect(done.result).toMatchObject({
      succeeded: 1,
      skipped: 1,
      details: [
        { filePath: ref, fileName: 'family.json (S1)', caseName: 'Mother', status: 'success' },
        { filePath: ref, fileName: 'family.json (S2)', caseName: 'Case A', status: 'skipped' }
      ]
    })
    expect(importSingleFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        caseName: 'Mother',
        vcfOptions: expect.objectContaining({ selectedSample: 'S1', fallbackGenomeBuild: 'GRCh38' })
      })
    )
  })

  test.each([
    [1, { succeeded: 1, failed: 0 }, { status: 'success' }],
    [99, { succeeded: 0, failed: 1 }, { status: 'failed', error: expect.stringContaining('audit') }]
  ])('after %i refused audit rows the user sees the right result', async (refusals, sums, file) => {
    const { start, status, gate, deps } = await setup()
    const execute = vi.mocked(deps.session.getWriteExecutor().execute)
    for (let i = 0; i < refusals; i++) execute.mockRejectedValueOnce(new Error('audit down'))
    const runId = nextRunId()
    await start(alice, runId)
    gate.resolve(IMPORTED)

    const done = await settledStatus(status, runId)
    expect(done).toMatchObject({ state: 'completed', result: { ...sums, details: [file] } })
    expect(execute.mock.calls).toHaveLength(Math.min(refusals + 1, 3))
    expect(execute.mock.lastCall?.[0]).toMatchObject({
      type: 'audit:append',
      params: [
        {
          entity_key: 'batch-import:start',
          new_value: { method: 'batch-import:start', case_id: 12 }
        }
      ]
    })
    execute.mockReset()
  })

  test.each([
    ['success', () => IMPORTED],
    ['error', () => Promise.reject(new Error('not a VCF'))]
  ])('counts the batch as %s when it ends, not when it is accepted', async (outcome, end) => {
    const { start, status, gate, deps } = await setup()
    const metrics = new AppMetrics({ app: 'varlens', environment: 'test' })
    deps.metrics = metrics
    const counted = (): string[] =>
      metrics
        .metricsText()
        .split('\n')
        .filter((line) => line.startsWith('varlens_operation_events_total{'))
    const runId = nextRunId()
    await start(alice, runId)
    expect(counted()).toEqual([])
    gate.resolve(end() as typeof IMPORTED)
    await settledStatus(status, runId)
    expect(counted()).toEqual([
      expect.stringMatching(new RegExp(`operation="batch-import",result="${outcome}"\\} 1$`))
    ])
  })

  test('a cancelled batch settles as a cancelled result', async () => {
    const { start, status, gate } = await setup()
    const runId = nextRunId()
    const accepted = (await start(alice, runId)) as { jobId: string }

    await jobRunner.cancel(accepted.jobId)
    gate.reject(new Error('Import cancelled'))

    const done = await settledStatus(status, runId)
    expect(done).toMatchObject({ state: 'completed', result: { cancelled: true, succeeded: 0 } })
    expect(jobRunner.get(accepted.jobId)).toMatchObject({ status: 'cancelled' })
  })

  test('a batch that cannot run is reported as failed, by event and by status', async () => {
    const { start, status, deps } = await setup()
    const runId = nextRunId()
    ;(
      deps.session.listCases as unknown as { mockRejectedValueOnce: (e: Error) => void }
    ).mockRejectedValueOnce(new Error('connection terminated'))

    const accepted = (await start(alice, runId)) as { accepted: boolean; jobId: string }
    expect(accepted.accepted).toBe(true)

    const done = await settledStatus(status, runId)
    expect(done).toMatchObject({
      state: 'failed',
      jobId: accepted.jobId,
      error: { code: expect.any(String), message: 'internal server error' }
    })
    expect((done.error as Record<string, unknown>).stack).toBeUndefined()
    expect(deps.events.publish).toHaveBeenCalledWith(7, 'batch-import:failed', {
      runId,
      jobId: accepted.jobId,
      error: done.error
    })
  })

  test('the same start call delivered twice is one batch, also when it arrives late', async () => {
    const { start, status, gate, reply, importSingleFile } = await setup()
    const runId = nextRunId()
    const accepted = await start(alice, runId)
    expect(await start(alice, runId)).toEqual(accepted)
    gate.resolve(IMPORTED)
    await settledStatus(status, runId)

    expect(await start(alice, runId)).toEqual(accepted)
    expect(reply.code).not.toHaveBeenCalled()
    expect(importSingleFile).toHaveBeenCalledOnce()
  })

  test('does not tell a user that somebody else uses a run id', async () => {
    const { start, status, gate, reply } = await setup()
    const runId = nextRunId()
    await start(alice, runId)
    gate.resolve(IMPORTED)
    await settledStatus(status, runId)

    // Bob reuses Alice's id: his request is judged on its own. (It fails on
    // the upload ref, which is Alice's, not on the run id.)
    const answer = (await start(bob, runId)) as { error?: string }
    expect(answer.error).not.toBe('invalid-run-id')
    expect(JSON.stringify(answer)).not.toContain('in use')
    void reply
  })

  test('refuses to start when an import is already in progress', async () => {
    const { start } = await setup()
    const { withActiveImportOperation } = await import('../../src/main/ipc/handlers/import-logic')
    await withActiveImportOperation(
      () => {},
      async () => {
        await expect(start(alice, nextRunId())).rejects.toThrow(/already in progress/i)
      }
    )
  })
})

describe('batch-import:status security policy', () => {
  test('is a poll: role-gated and owner-scoped, but not audited per tick', () => {
    const policy = DISPATCHER_SECURITY_MAP['batch-import:status']
    // A client polls it every 15 s for the whole batch; the start is the audited write.
    expect(policy).toMatchObject({ kind: 'read', minRole: 'analyst' })
    expect(policy.audit).toMatchObject({ mode: 'exempt' })
    expect(DISPATCHER_SECURITY_MAP['jobs:get'].audit).toMatchObject({ mode: 'exempt' })
    expect(DISPATCHER_SECURITY_MAP['batch-import:start'].kind).toBe('write')
  })
})

describe('WebRuns', () => {
  const result = { succeeded: 1, failed: 0, skipped: 0, cancelled: false, details: [] }
  const owner = { userId: 7, isAdmin: false }
  const TTL_MS = 60_000
  const runsAt = (now: () => number, limits = { maxRuns: 200, maxRunsPerUser: 200 }) =>
    new WebRuns<typeof result>(
      { ttlMs: TTL_MS, ...limits, events: { complete: 'c', failed: 'f', withResult: true } },
      now
    )

  test('a run id belongs to its user: another user can neither see nor collide with it', () => {
    const runs = runsAt(() => 0)
    runs.start('shared-id', 7, { jobId: 'job-alice' })

    // Not "in use" for anybody else, so a refusal cannot be used to probe ids.
    expect(runs.has('shared-id', 8)).toBe(false)
    expect(runs.has('shared-id', 7)).toBe(true)

    runs.start('shared-id', 8, { jobId: 'job-bob' })
    runs.complete('shared-id', 8, result)
    expect(runs.status('shared-id', { userId: 7, isAdmin: false })).toEqual({
      state: 'running',
      jobId: 'job-alice'
    })
    expect(runs.status('shared-id', { userId: 8, isAdmin: false }).state).toBe('completed')
    expect(runs.status('shared-id', { userId: 9, isAdmin: false })).toEqual({ state: 'unknown' })
    // An admin follows a run by its id, their own first.
    expect(runs.status('shared-id', { userId: 1, isAdmin: true }).state).toBe('running')
  })

  test('forgets a settled run after its retention time, never a running one', () => {
    let now = 1_000
    const runs = runsAt(() => now)
    runs.start('running', 7, { jobId: 'job-a' })
    runs.start('done', 7, { jobId: 'job-b' })
    runs.complete('done', 7, result)

    now += TTL_MS - 1
    expect(runs.status('done', owner).state).toBe('completed')
    now += 2
    expect(runs.status('done', owner)).toEqual({ state: 'unknown' })
    expect(runs.status('running', owner)).toEqual({ state: 'running', jobId: 'job-a' })
    expect(runs.has('done', 7)).toBe(false)
  })

  test('bounds the number of settled runs it keeps', () => {
    let now = 0
    const runs = runsAt(() => now)
    for (let index = 0; index < 250; index++) {
      runs.start(`run-${index}`, 7, { jobId: `job-${index}` })
      now += 1
      runs.complete(`run-${index}`, 7, result)
    }
    expect(runs.status('run-0', owner)).toEqual({ state: 'unknown' })
    expect(runs.status('run-249', owner).state).toBe('completed')
  })

  test('bounds what one user keeps without taking anything from another', () => {
    let now = 0
    const runs = runsAt(() => now, { maxRuns: 10, maxRunsPerUser: 2 })
    const done = (runId: string, userId: number): void => {
      now += 1
      runs.start(runId, userId)
      runs.complete(runId, userId, result)
    }
    done('other', 8)
    for (const runId of ['a', 'b', 'c']) done(runId, 7)
    const states = ['a', 'b', 'c'].map((runId) => runs.status(runId, owner).state)
    expect(states).toEqual(['unknown', 'completed', 'completed'])
    expect(runs.status('other', { userId: 8, isAdmin: false }).state).toBe('completed')
  })

  test('lets go of a result when its time is over, also if nobody asks again', () => {
    vi.useFakeTimers()
    try {
      const runs = runsAt(Date.now)
      runs.start('done', 7)
      runs.complete('done', 7, result)
      const kept = (runs as unknown as { runs: Map<string, unknown> }).runs
      vi.advanceTimersByTime(TTL_MS)
      expect(kept.size).toBe(1)
      vi.advanceTimersByTime(2)
      expect(kept.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
