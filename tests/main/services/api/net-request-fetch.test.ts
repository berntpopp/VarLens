import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import type { ClientRequest } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { netRequestFetch } from '../../../../src/main/services/api/net-request-fetch'

/** A request that Electron answers with one event. */
function answering(event: 'response' | 'redirect', ...args: unknown[]) {
  const outgoing = Object.assign(new EventEmitter(), {
    abort: vi.fn(),
    end: () => void setImmediate(() => outgoing.emit(event, ...args))
  })
  const fetch = netRequestFetch(() => outgoing as unknown as ClientRequest)
  return { outgoing, answer: fetch('https://example.org/data') }
}

const incoming = (statusCode: number, headers: Record<string, string | string[]> = {}): Readable =>
  Object.assign(Readable.from([Buffer.from('body')]), { statusCode, statusMessage: 'x', headers })

describe('netRequestFetch', () => {
  it('answers with status, headers and body', async () => {
    const { answer } = answering('response', incoming(200, { 'x-many': ['a', 'b'] }))
    const response = await answer
    expect([response.status, response.headers.get('x-many')]).toEqual([200, 'a, b'])
    expect(await response.text()).toBe('body')
  })

  it.each([
    ['a status above 599', 'response', [incoming(600)]],
    ['header text that is not Latin-1', 'response', [incoming(200, { 'x-name': 'Žluť' })]],
    ['a redirect target that is not Latin-1', 'redirect', [302, 'GET', 'https://example.org/Ž']]
  ] as const)('rejects %s instead of leaving the caller waiting', async (_what, event, args) => {
    const { outgoing, answer } = answering(event, ...args)
    await expect(answer).rejects.toThrow()
    expect(outgoing.abort).toHaveBeenCalled()
  })
})
