/**
 * Session-safe SSE (`GET /api/events`, PR-W6): event ids + Last-Event-ID
 * replay, heartbeat, revalidation and close-on-revoke, over a real socket
 * (inject() cannot observe a hijacked streaming response).
 */
import { Agent, get, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, test } from 'vitest'
import fastify, { type FastifyInstance } from 'fastify'

import { registerEventStream, WebEventHub } from '../../src/web/server/events'

let app: FastifyInstance | undefined
afterEach(async () => {
  await app?.close()
  app = undefined
})

interface Harness {
  hub: WebEventHub
  valid: { current: boolean }
  open: (headers?: Record<string, string>, agent?: Agent) => Promise<Stream>
}

interface Stream {
  res: IncomingMessage
  text: () => string
  waitFor: (pattern: RegExp) => Promise<void>
  ended: Promise<void>
}

async function harness(heartbeatMs = 1000): Promise<Harness> {
  const hub = new WebEventHub()
  const valid = { current: true }
  app = fastify()
  app.addHook('onRequest', async (request) => {
    const user = request.headers['x-test-user']
    request.session = (
      user === undefined
        ? {}
        : { user: { id: Number(user), username: `u${user}`, role: 'user' }, sid: `sid-${user}` }
    ) as never
  })
  registerEventStream(app, hub, {
    heartbeatMs,
    revalidate: async () => (valid.current ? { role: 'user' } : undefined)
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address() as AddressInfo

  const open = (headers: Record<string, string> = {}, agent?: Agent): Promise<Stream> =>
    new Promise((resolve, reject) => {
      const req = get({ host: '127.0.0.1', port, path: '/api/events', headers, agent }, (res) => {
        let buffer = ''
        const waiters: Array<{ pattern: RegExp; done: () => void }> = []
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          buffer += chunk
          for (const waiter of [...waiters]) {
            if (waiter.pattern.test(buffer)) {
              waiters.splice(waiters.indexOf(waiter), 1)
              waiter.done()
            }
          }
        })
        const ended = new Promise<void>((done) => res.on('end', () => done()))
        resolve({
          res,
          text: () => buffer,
          ended,
          waitFor: (pattern) =>
            pattern.test(buffer)
              ? Promise.resolve()
              : new Promise((done) => waiters.push({ pattern, done }))
        })
      })
      req.on('error', reject)
    })
  return { hub, valid, open }
}

describe('GET /api/events', () => {
  test('rejects an unauthenticated stream', async () => {
    const { open } = await harness()
    const stream = await open()
    expect(stream.res.statusCode).toBe(401)
  })

  test('sends ids and replays missed events for the same user after Last-Event-ID', async () => {
    const { hub, open } = await harness()
    const first = await open({ 'x-test-user': '1' })
    await first.waitFor(/: connected/)
    hub.publish(1, 'jobs:changed', { n: 1 })
    await first.waitFor(/"n":1/)
    const id = /id: (\S+)\nevent: jobs:changed/.exec(first.text())?.[1]
    expect(id).toBe(`${hub.bootId}.1`)
    first.res.destroy()

    hub.publish(1, 'jobs:changed', { n: 2 })
    hub.publish(2, 'jobs:changed', { n: 99 })
    const resumed = await open({ 'x-test-user': '1', 'last-event-id': id! })
    await resumed.waitFor(/"n":2/)
    expect(resumed.text()).not.toContain('"n":99')
    expect(resumed.text()).not.toContain('"n":1}')
    resumed.res.destroy()
  })

  test('asks the client to resync when the gap cannot be replayed', async () => {
    const { open } = await harness()
    const stream = await open({ 'x-test-user': '1', 'last-event-id': 'previous-boot.7' })
    await stream.waitFor(/event: events:resync/)
    // The next reconnect starts from here, not from the id of the previous boot.
    await stream.waitFor(/id: (?!previous-boot)\S+\n\n/)
    stream.res.destroy()
  })

  test('replays the reconnect gap of a stream that had no event yet', async () => {
    const { hub, open } = await harness()
    hub.publish(1, 'jobs:changed', { n: 1 })
    const quiet = await open({ 'x-test-user': '1' })
    // Id only, no data: the browser keeps the id and fires nothing.
    await quiet.waitFor(/\n\nid: \S+\n\n/)
    const id = /\n\nid: (\S+)\n\n/.exec(quiet.text())![1]
    expect(quiet.text().replace('event: events:heartbeat', '')).not.toContain('event:')

    hub.reopenSession('sid-1')
    await quiet.ended
    hub.publish(1, 'jobs:changed', { n: 2 })

    const resumed = await open({ 'x-test-user': '1', 'last-event-id': id })
    await resumed.waitFor(/"n":2/)
    expect(resumed.text()).not.toContain('"n":1')
    expect(resumed.text()).not.toContain('events:resync')
    // Replayed events first: the closing id must not skip them.
    await resumed.waitFor(/"n":2\}\n\nid: \S+\n\n/)
    resumed.res.destroy()
  })

  test('heartbeats, and closes the stream once the session is no longer valid', async () => {
    const { valid, open } = await harness(50)
    const stream = await open({ 'x-test-user': '1' })
    // Named, so that the page sees them (a comment it does not); the first one at once.
    await stream.waitFor(/(event: events:heartbeat\ndata: \d+\n\n[^]*){3}/)
    expect(stream.text()).not.toMatch(/id: .*\nevent: events:heartbeat/)
    valid.current = false
    await stream.ended
    expect(stream.text()).toContain('event: session:revoked')
  })

  test('logout of one browser session closes only that session’s stream', async () => {
    const { hub, open } = await harness()
    const mine = await open({ 'x-test-user': '1' })
    const other = await open({ 'x-test-user': '2' })
    await mine.waitFor(/: connected/)
    await other.waitFor(/: connected/)

    hub.closeSession('sid-1')
    await mine.ended
    expect(mine.text()).toContain('event: session:revoked')
    expect(hub.subscriberCount()).toBe(1)
    other.res.destroy()
  })

  test('reopening a session ends its stream without revoking it', async () => {
    const { hub, open } = await harness()
    const mine = await open({ 'x-test-user': '1' })
    const other = await open({ 'x-test-user': '2' })
    await mine.waitFor(/: connected/)
    await other.waitFor(/: connected/)

    hub.reopenSession('sid-1')
    await mine.ended
    expect(mine.text()).not.toContain('session:revoked')
    expect(hub.subscriberCount()).toBe(1)
    other.res.destroy()
  })

  test('closeAll lets a server with open streams close', async () => {
    const { hub, open } = await harness()
    const agent = new Agent({ keepAlive: true })
    const stream = await open({ 'x-test-user': '1' }, agent)
    await stream.waitFor(/: connected/)

    // The client keeps its socket for reuse, as a browser does.
    hub.closeAll()
    await app!.close()
    await stream.ended
    expect(stream.text()).not.toContain('session:revoked')
    agent.destroy()
  })

  test('broadcast events are delivered to all connected users', async () => {
    const { hub, open } = await harness()
    const u1 = await open({ 'x-test-user': '1' })
    const u2 = await open({ 'x-test-user': '2' })
    await u1.waitFor(/: connected/)
    await u2.waitFor(/: connected/)

    hub.publish(undefined, 'cohort:summaryRebuilt', { is_stale: true })
    await u1.waitFor(/cohort:summaryRebuilt/)
    await u2.waitFor(/cohort:summaryRebuilt/)

    expect(u1.text()).toContain('"is_stale":true')
    expect(u2.text()).toContain('"is_stale":true')
    u1.res.destroy()
    u2.res.destroy()
  })

  test('a burst of hints neither pushes out job events nor asks for a resync', async () => {
    const { hub, open } = await harness()
    const first = await open({ 'x-test-user': '1' })
    hub.publish(1, 'jobs:changed', { n: 1 })
    await first.waitFor(/"n":1/)
    const id = /id: (\S+)\nevent: jobs:changed/.exec(first.text())![1]
    first.res.destroy()

    hub.publish(1, 'jobs:changed', { n: 2 })
    hub.publishHint('other', { cell: 1 }, { cell: 'any' })
    for (let row = 1; row <= 3000; row++) hub.publishHint('changed', { row }, { row: 'any' })
    hub.publish(1, 'jobs:changed', { n: 3 })

    const resumed = await open({ 'x-test-user': '1', 'last-event-id': id })
    await resumed.waitFor(/"n":3/)
    const data = [...resumed.text().matchAll(/^data: ({.+)$/gm)].map(([, json]) => JSON.parse(json))
    expect(resumed.text()).not.toContain('events:resync')
    // In order; for each type, one hint stands in for those that are gone.
    expect(data.slice(0, 4)).toEqual([{ n: 2 }, { cell: 'any' }, { row: 'any' }, { row: 2001 }])
    expect(data).toHaveLength(1004)
    resumed.res.destroy()

    // Nothing is made up for a stream that missed none of the lost hints.
    const last = /id: (\S+)\nevent: jobs:changed\ndata: \{"n":3/.exec(resumed.text())![1]
    const upToDate = await open({ 'x-test-user': '2', 'last-event-id': last })
    hub.publishHint('changed', { row: 'next' }, { row: 'any' })
    await upToDate.waitFor(/"row":"next"/)
    expect(upToDate.text()).not.toContain('"row":"any"')
    upToDate.res.destroy()
  })
})
