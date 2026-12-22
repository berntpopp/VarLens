/** Shared web event stream: reconnect with every subscriber, final only on revocation. */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { EVENTS_RESYNC_DOM_EVENT } from '../../src/shared/ipc/domains/jobs'

vi.mock('../../src/web/client/transport', () => ({ API_BASE: '/api' }))

import { subscribeWebEvent } from '../../src/web/client/sse'

class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2
  static opened: FakeEventSource[] = []
  static get last(): FakeEventSource {
    return FakeEventSource.opened[FakeEventSource.opened.length - 1]
  }
  readyState = 0

  constructor(readonly url: string) {
    super()
    FakeEventSource.opened.push(this)
  }

  open(): void {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
  /** What a browser does with a 502 or 429: no further attempt. */
  refuse(): void {
    this.readyState = FakeEventSource.CLOSED
    this.dispatchEvent(new Event('error'))
  }
  /** Network error: the browser reconnects on its own. */
  interrupt(): void {
    this.readyState = 0
    this.dispatchEvent(new Event('error'))
  }
  send(type: string, data: unknown): void {
    if (this.readyState === FakeEventSource.CLOSED) return
    this.dispatchEvent(Object.assign(new Event(type), { data: JSON.stringify(data) }))
  }
  close(): void {
    this.readyState = FakeEventSource.CLOSED
  }
}

describe('shared web event stream', () => {
  const page = new EventTarget()
  const resync = vi.fn()
  const unsubscribes: Array<() => void> = []
  const subscribe = (type: string): ReturnType<typeof vi.fn> => {
    const callback = vi.fn()
    unsubscribes.push(subscribeWebEvent(type, callback))
    return callback
  }

  beforeEach(() => {
    vi.useFakeTimers()
    FakeEventSource.opened = []
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('window', page)
    resync.mockClear()
    page.addEventListener(EVENTS_RESYNC_DOM_EVENT, resync)
  })
  afterEach(() => {
    for (const unsubscribe of unsubscribes.splice(0)) unsubscribe()
    page.removeEventListener(EVENTS_RESYNC_DOM_EVENT, resync)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  test('a refused reconnect is retried, with all subscribers and a resync', () => {
    const jobs = subscribe('jobs:changed')
    const summary = subscribe('cohort:summaryRebuilt')
    FakeEventSource.last.open()
    expect(resync).not.toHaveBeenCalled()

    FakeEventSource.last.refuse()
    vi.advanceTimersByTime(1_000)
    expect(FakeEventSource.opened).toHaveLength(2)
    FakeEventSource.last.open()
    FakeEventSource.last.send('jobs:changed', { id: 1 })
    FakeEventSource.last.send('cohort:summaryRebuilt', { is_stale: true })

    expect(resync).toHaveBeenCalledOnce()
    expect(jobs).toHaveBeenCalledExactlyOnceWith({ id: 1 })
    expect(summary).toHaveBeenCalledExactlyOnceWith({ is_stale: true })
  })

  test('waits longer after every failure, up to a minute', () => {
    subscribe('jobs:changed')
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const waits = Array.from({ length: 8 }, () => {
      FakeEventSource.last.refuse()
      const before = FakeEventSource.opened.length
      const start = Date.now()
      for (let i = 0; i < 200 && FakeEventSource.opened.length === before; i++) {
        vi.advanceTimersByTime(500)
      }
      return Date.now() - start
    })
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
  })

  test('leaves the reconnect after a network error to the browser', () => {
    const jobs = subscribe('jobs:changed')
    FakeEventSource.last.open()
    FakeEventSource.last.interrupt()
    vi.advanceTimersByTime(120_000)
    FakeEventSource.last.open()
    FakeEventSource.last.send('jobs:changed', 1)
    expect(FakeEventSource.opened).toHaveLength(1)
    expect(jobs).toHaveBeenCalledOnce()
  })

  test('stays closed after a revocation until somebody subscribes again', () => {
    const jobs = subscribe('jobs:changed')
    FakeEventSource.last.open()
    FakeEventSource.last.send('session:revoked', { reason: 'revoked' })
    vi.advanceTimersByTime(600_000)
    expect(FakeEventSource.opened).toHaveLength(1)
    expect(FakeEventSource.last.readyState).toBe(FakeEventSource.CLOSED)

    subscribe('import:progress')
    FakeEventSource.last.open()
    FakeEventSource.last.send('jobs:changed', 2)
    expect(jobs).toHaveBeenCalledExactlyOnceWith(2)
  })

  test('the last unsubscribe ends the connection and a pending retry', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.refuse()
    unsubscribes.splice(0).forEach((unsubscribe) => unsubscribe())
    vi.advanceTimersByTime(600_000)
    expect(FakeEventSource.opened).toHaveLength(1)
  })
})
