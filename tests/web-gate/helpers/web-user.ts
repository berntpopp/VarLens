/**
 * A signed-in browser user of a listening web server: real sockets, a session
 * cookie, and the event stream as an EventSource reads it.
 */
import type { AddressInfo } from 'node:net'

import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { expect, vi } from 'vitest'

import { PostgresWebAuthService } from '../../../src/web/auth/PostgresWebAuthService'

/** The server a user talks to; `base` changes when it is restarted. */
export interface ListeningServer {
  app: FastifyInstance
  base: string
  pool: Pool
  schema: string
}

export async function listen(): Promise<Pick<ListeningServer, 'app' | 'base'>> {
  const { buildApp } = await import('../../../src/web/server')
  const app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  return { app, base: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` }
}

export interface StreamEvent {
  id: string
  type: string
  data: { runId?: string } & Record<string, unknown>
}

export class WebUser {
  private cookie = ''
  constructor(
    protected readonly server: ListeningServer,
    readonly name: string
  ) {}

  /** Creates the account, signs in and replaces the temporary password. */
  static async create<T extends WebUser>(
    this: new (server: ListeningServer, name: string) => T,
    server: ListeningServer,
    name: string,
    role: 'analyst' | 'admin' = 'analyst'
  ): Promise<T> {
    const auth = new PostgresWebAuthService(server)
    const user = new this(server, name)
    const [temporary, active] = [`${name}-temporary-2026`, `${name}-active-password-2026`]
    await auth.createUser(name, name, temporary, 'setup', role)
    await user.call('auth', 'login', name, temporary)
    await user.call('auth', 'changePassword', temporary, active)
    await user.call('cases', 'list')
    return user
  }

  protected async request(path: string, init: RequestInit): Promise<Response> {
    const { base } = this.server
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

/** `vi.waitFor`, whose second of patience is too short on a busy machine. */
export const eventually = <T>(check: () => T | Promise<T>): Promise<T> =>
  vi.waitFor(check, { timeout: 20_000, interval: 50 })
