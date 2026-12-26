import { afterEach, describe, expect, test, vi } from 'vitest'

import { EVENTS_RESYNC_DOM_EVENT } from '../../src/shared/ipc/domains/jobs'
import { httpInvoke } from '../../src/web/client/transport'

function stubFetch(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status }))
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('httpInvoke on 401', () => {
  test('reloads into the login wall when the session is gone', async () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    stubFetch(401, {
      code: 'UNAUTHENTICATED',
      message: 'authentication required',
      userMessage: 'Please log in to continue.'
    })

    await httpInvoke('cases', 'list', [])

    expect(reload).toHaveBeenCalledOnce()
  })

  test('does not reload on a user-mistake 401 (wrong current password)', async () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
    // The real body of auth:changePassword with a wrong current password.
    stubFetch(401, { success: false, error: 'old-password-invalid' })

    await expect(httpInvoke('auth', 'changePassword', ['old', 'new'])).rejects.toThrow(
      'old-password-invalid'
    )

    expect(reload).not.toHaveBeenCalled()
  })
})

describe('httpInvoke of a request with a limit', () => {
  /** A server that never answers; the request ends only when it is given up. */
  function stubSilence(): void {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, { signal }: RequestInit) =>
          new Promise((_resolve, reject) =>
            signal?.addEventListener('abort', () => reject(signal.reason as Error))
          )
      )
    )
  }
  afterEach(() => vi.useRealTimers())

  test.each([
    ['upsertPerCase', [1, 2, {}], 5000],
    ['upsertGlobal', ['1', 5, 'A', 'G', {}, 'GRCh38'], 5000],
    ['batchUpsertPerCase', [1, Array.from({ length: 101 }, (_, i) => i), { starred: true }], 7000]
  ])('gives %s up at the timeout', async (method, args, ms) => {
    stubSilence()
    const ended = vi.fn()
    httpInvoke('annotations', method, args).catch((e: DOMException) => ended(e.name))
    await vi.advanceTimersByTimeAsync(ms - 1)
    expect(ended).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(ended).toHaveBeenCalledWith('TimeoutError')
  })

  test.each([
    ['panels', 'update', 10_000, 1],
    ['analysisGroups', 'update', 10_000, 1],
    ['caseMetrics', 'listForCase', 15_000, 0]
  ])('gives %s.%s of a locked form up as well', async (domain, method, ms, rereads) => {
    stubSilence()
    const reread = vi.fn()
    window.addEventListener(EVENTS_RESYNC_DOM_EVENT, reread)
    const ended = vi.fn()
    httpInvoke(domain, method, [1]).catch((e: DOMException) => ended(e.name))
    await vi.advanceTimersByTimeAsync(ms - 1)
    expect(ended).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(ended).toHaveBeenCalledWith('TimeoutError')
    expect(reread).toHaveBeenCalledTimes(rereads)
    window.removeEventListener(EVENTS_RESYNC_DOM_EVENT, reread)
  })

  test('waits for any other call', async () => {
    stubSilence()
    const ended = vi.fn()
    httpInvoke('annotations', 'batchGet', [1, []]).finally(ended)
    httpInvoke('cases', 'delete', [1]).finally(ended)
    // Tags are not read again, so a timeout could only guess what is stored.
    httpInvoke('annotations', 'batchUpsertPerCase', [1, [1, 2], { tag_id: 5 }]).finally(ended)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(ended).not.toHaveBeenCalled()
  })
})
