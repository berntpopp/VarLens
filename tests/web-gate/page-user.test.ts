/** A page that was loaded for one user stays open while another one signs in. */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import fastify, { type FastifyInstance } from 'fastify'

import { SESSION_ENDED_DOM_EVENT } from '../../src/shared/ipc/domains/jobs'
import { registerSessions } from '../../src/web/server/auth'
import { registerWebRateLimit } from '../../src/web/server/rate-limit'
import { appendDocumentedDispatcherPaths } from '../../src/web/server/routes/openapi-paths'

describe('server', () => {
  let app: FastifyInstance
  let cookie: string
  const handled = vi.fn()

  beforeEach(async () => {
    handled.mockClear()
    vi.stubEnv('VARLENS_SESSION_SECRET_HEX', 'ab'.repeat(32))
    app = fastify()
    await registerWebRateLimit(app)
    await registerSessions(app, {
      authService: {
        getSessionUser: async () => ({
          id: 2,
          username: 'two',
          role: 'analyst',
          is_active: 1,
          must_change_password: 0,
          password_changed_at: null
        })
      } as never
    })
    app.post('/test-login', async (request) => {
      request.session.user = { id: 2, username: 'two', role: 'analyst', passwordChangedAt: null }
      return {}
    })
    const handler = async (): Promise<object> => {
      handled()
      return {}
    }
    app.post('/api/:domain/:method', handler)
    app.delete('/api/import/upload', handler)
    app.get('/api/events', handler)
    const login = await app.inject({ method: 'POST', url: '/test-login' })
    cookie = String(login.headers['set-cookie']).split(';', 1)[0]
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await app.close()
  })

  const send = (method: 'POST' | 'DELETE' | 'GET', url: string, loadedFor?: string) =>
    app.inject({
      method,
      url,
      headers: {
        'sec-fetch-site': 'same-origin',
        cookie,
        ...(loadedFor === undefined ? {} : { 'x-varlens-user': loadedFor })
      }
    })

  test.each([
    ['a write', 'POST', '/api/annotations/upsertPerCase', '1'],
    ['a read', 'POST', '/api/cases/list', '1'],
    ['a sign-out', 'POST', '/api/auth/logout', '1'],
    ['an upload that is discarded', 'DELETE', '/api/import/upload?ref=x', '1'],
    ['an event stream', 'GET', '/api/events?user=1', undefined]
  ] as const)('refuses %s of a page of another user', async (_name, method, url, loadedFor) => {
    const answer = await send(method, url, loadedFor)
    expect(answer.statusCode).toBe(409)
    expect(answer.json()).toMatchObject({ code: 'OTHER_USER' })
    expect(answer.headers['x-varlens-user']).toBe('2')
    expect(handled).not.toHaveBeenCalled()
  })

  test('serves the page of the signed-in user, and clients that name nobody', async () => {
    for (const loadedFor of ['2', undefined]) {
      const answer = await send('POST', '/api/cases/list', loadedFor)
      expect(answer.statusCode).toBe(200)
      expect(answer.headers['x-varlens-user']).toBe('2')
    }
    expect((await send('GET', '/api/events?user=2')).statusCode).toBe(200)
  })

  test('is documented for every operation that needs a session', () => {
    const paths = appendDocumentedDispatcherPaths({ paths: {} }).paths as Record<
      string,
      { post: { parameters?: Array<{ name: string }>; responses: Record<string, unknown> } }
    >
    const names = (path: string) => paths[path].post.parameters?.map(({ name }) => name) ?? []
    expect(names('/api/annotations/upsertPerCase')).toContain('x-varlens-user')
    expect(names('/api/import/upload')).toContain('x-varlens-user')
    expect(paths['/api/annotations/upsertPerCase'].post.responses).toHaveProperty('409')
    expect(names('/api/auth/login')).toEqual([])
  })
})

describe('page', () => {
  const newDocument = () =>
    Object.assign(new EventTarget(), {
      visibilityState: 'visible',
      documentElement: { style: { display: '' } }
    })
  let page: EventTarget
  let doc: ReturnType<typeof newDocument>
  const reload = vi.fn()
  const fetchMock = vi.fn()
  let signedIn: string | null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    signedIn = '1'
    page = new EventTarget()
    doc = newDocument()
    reload.mockClear()
    fetchMock.mockReset()
    fetchMock.mockImplementation(
      async () =>
        new Response('{}', {
          status: 200,
          headers: signedIn === null ? {} : { 'x-varlens-user': signedIn }
        })
    )
    vi.stubGlobal('window', page)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('location', { reload })
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const sentFor = (): unknown =>
    (fetchMock.mock.lastCall?.[1] as { headers: Record<string, string> }).headers['x-varlens-user']

  async function load(): Promise<(typeof import('../../src/web/client/transport'))['httpInvoke']> {
    const { httpInvoke } = await import('../../src/web/client/transport')
    const { watchSignedInUser } = await import('../../src/web/client/page-user-watch')
    watchSignedInUser()
    await httpInvoke('auth', 'currentUser', [])
    return httpInvoke
  }

  test('names the user of its first answer in every later request', async () => {
    const httpInvoke = await load()
    expect(sentFor()).toBeUndefined()
    await httpInvoke('cases', 'list', [])
    expect(sentFor()).toBe('1')
    expect(reload).not.toHaveBeenCalled()
  })

  test('names it when it opens the event stream', async () => {
    const opened = vi.fn()
    class Stream extends EventTarget {
      constructor(url: string) {
        super()
        opened(url)
      }
      close(): void {}
    }
    vi.stubGlobal('EventSource', Stream)
    await load()
    const { subscribeWebEvent } = await import('../../src/web/client/sse')
    subscribeWebEvent('jobs:changed', () => undefined)()
    expect(opened).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/events\?user=1$/))
  })

  test('is hidden and loaded again, once, when another user is signed in', async () => {
    const httpInvoke = await load()
    signedIn = '2'
    await Promise.all([httpInvoke('cases', 'list', []), httpInvoke('tags', 'list', [])])
    expect(sentFor()).toBe('1')
    expect(reload).toHaveBeenCalledOnce()
    expect(doc.documentElement.style.display).toBe('none')
  })

  test.each(['focus', 'online', 'pageshow', 'visibilitychange'])('asks on %s', async (type) => {
    await load()
    signedIn = '2'
    const target = type === 'visibilitychange' ? doc : page
    target.dispatchEvent(new Event(type))
    await vi.advanceTimersByTimeAsync(0)
    expect(reload).toHaveBeenCalledOnce()
  })

  test('keeps asking while it shows what was typed before the session ended', async () => {
    await load()
    signedIn = null
    page.dispatchEvent(new Event(SESSION_ENDED_DOM_EVENT))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(reload).not.toHaveBeenCalled()
    signedIn = '2'
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reload).toHaveBeenCalledOnce()
  })

  test('learns from another tab at once', async () => {
    vi.useRealTimers()
    await load()
    const otherTab = new BroadcastChannel('varlens:page-user')
    try {
      otherTab.postMessage('1')
      await new Promise((resolve) => setImmediate(resolve))
      expect(reload).not.toHaveBeenCalled()
      otherTab.postMessage('2')
      await vi.waitFor(() => expect(reload).toHaveBeenCalled())
    } finally {
      otherTab.close()
    }
  })
})
