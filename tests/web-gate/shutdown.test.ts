/** Shutdown always ends: open requests are cut, and a stuck close has a deadline. */
import { get } from 'node:http'
import type { AddressInfo } from 'node:net'

import fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { JobRunner } from '../../src/main/services/jobs/JobRunner'
import { WebEventHub } from '../../src/web/server/events'
import { createWebRuntimeServices } from '../../src/web/server/runtime-services'
import { createShutdown } from '../../src/web/server/shutdown'

let app: FastifyInstance | undefined
afterEach(async () => {
  app?.server.closeAllConnections()
  await app?.close()
  app = undefined
})

describe('createShutdown', () => {
  test('cuts a request that never ends, then runs the close hooks and exits 0', async () => {
    app = fastify()
    const flushed = vi.fn()
    app.addHook('onClose', async () => flushed())
    const reached = new Promise<void>((resolve) => {
      app!.get('/hang', () => {
        resolve()
        return new Promise(() => undefined)
      })
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    get({ port: (app.server.address() as AddressInfo).port, path: '/hang' }).on(
      'error',
      () => undefined
    )
    await reached

    const exit = vi.fn()
    await createShutdown({ app, metricsServer: undefined, exit, drainMs: 50 })('SIGTERM')
    expect(flushed).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  test('exits 1 at the deadline when closing hangs', async () => {
    app = fastify()
    const stuck = { log: app.log, server: app.server, close: () => new Promise(() => undefined) }
    const code = await new Promise((resolve) => {
      void createShutdown({
        app: stuck as never,
        metricsServer: undefined,
        exit: resolve,
        drainMs: 5,
        deadlineMs: 20
      })('SIGTERM')
    })
    expect(code).toBe(1)
  })
})

describe('web runtime case deletion', () => {
  test('also when it failed after some cases: other lists still show those', async () => {
    const events = new WebEventHub()
    const heard: unknown[] = []
    events.subscribe({ userId: 2, role: 'viewer' }, ({ payload }) => heard.push(payload))
    const runtime = createWebRuntimeServices({
      pool: {
        query: vi.fn(async () => ({ rows: [] })),
        connect: vi.fn(async () => Promise.reject(new Error('connection lost')))
      } as never,
      schema: 'public',
      events,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      env: {},
      runner: new JobRunner()
    })
    const job = runtime.jobs.caseDelete.start({ mode: 'ids', ids: [1, 2] }, 1)
    await expect(job.result).rejects.toThrow('connection lost')
    await runtime.close()
    expect(heard).toEqual([{ is_stale: true }, { is_stale: false }])
  })

  test('tells every session, not only the one that deletes, that the cohort changed', async () => {
    const events = new WebEventHub()
    const heard: unknown[] = []
    events.subscribe({ userId: 2, role: 'viewer' }, ({ type, payload }) =>
      heard.push([type, payload])
    )
    const runtime = createWebRuntimeServices({
      pool: { query: vi.fn(async () => ({ rows: [] })) } as never,
      schema: 'public',
      events,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      env: {},
      runner: new JobRunner()
    })
    await runtime.jobs.caseDelete.start({ mode: 'all' }, 1).result
    await runtime.close()
    expect(heard).toEqual([
      ['cohort:summaryRebuilt', { is_stale: true }],
      ['cohort:summaryRebuilt', { is_stale: false }]
    ])
  })
})

describe('web runtime stopWork', () => {
  test('cancels running jobs, and close() waits for them', async () => {
    const runner = new JobRunner()
    const runtime = createWebRuntimeServices({
      pool: { query: vi.fn(async () => ({ rows: [] })) } as never,
      schema: 'public',
      events: new WebEventHub(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      env: {},
      runner
    })
    const steps: string[] = []
    const job = runner.enqueue('import_batch', {}, async ({ signal }) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve))
      steps.push('stopped')
    })

    runtime.stopWork()
    await runtime.close()
    steps.push('closed')
    await job.result
    expect(steps).toEqual(['stopped', 'closed'])
    expect(runner.get(job.id)?.status).toBe('cancelled')
  })
})
