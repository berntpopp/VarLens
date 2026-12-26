/** Shared web event stream: reconnect with every subscriber, final only on revocation. */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  EVENTS_INTERRUPTED_DOM_EVENT,
  EVENTS_RESYNC_DOM_EVENT,
  SESSION_ENDED_DOM_EVENT
} from '../../src/shared/ipc/domains/jobs'

const httpInvoke = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ id: 1 })))
vi.mock('../../src/web/client/transport', () => ({ API_BASE: '/api', httpInvoke }))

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

  /** The server sends a heartbeat first. */
  open(): void {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
    this.send('events:heartbeat', 1)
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
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const resync = vi.fn()
  let isInterrupted: boolean | undefined
  let noticeChanges = 0
  page.addEventListener(EVENTS_INTERRUPTED_DOM_EVENT, (event) => {
    isInterrupted = (event as CustomEvent<boolean>).detail
    noticeChanges++
  })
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
    vi.stubGlobal('document', doc)
    doc.visibilityState = 'visible'
    isInterrupted = false
    noticeChanges = 0
    resync.mockClear()
    httpInvoke.mockClear()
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

  test('leaves a short network error to the browser, which gets a replay', () => {
    const jobs = subscribe('jobs:changed')
    FakeEventSource.last.open()
    FakeEventSource.last.interrupt()
    vi.advanceTimersByTime(40_000)
    FakeEventSource.last.open()
    FakeEventSource.last.send('jobs:changed', 1)
    expect(FakeEventSource.opened).toHaveLength(1)
    expect(jobs).toHaveBeenCalledOnce()
  })

  test('a stream that fell silent is replaced, and what is shown is read again', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.open()
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(15_000)
      FakeEventSource.last.send('events:heartbeat', i)
    }
    expect(FakeEventSource.opened).toHaveLength(1)
    expect(isInterrupted).toBe(false)

    vi.advanceTimersByTime(44_000)
    expect(isInterrupted).toBe(false)
    vi.advanceTimersByTime(2_000)
    expect(isInterrupted).toBe(true)
    expect(FakeEventSource.opened).toHaveLength(2)
    expect(FakeEventSource.opened[0].readyState).toBe(FakeEventSource.CLOSED)
    expect(resync).not.toHaveBeenCalled()
    FakeEventSource.last.open()
    expect(resync).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(3_000)
    expect(isInterrupted).toBe(false)
  })

  test('says so while the server refuses the stream, and reads again after it', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.refuse()
    expect(isInterrupted).toBe(true)
    vi.advanceTimersByTime(1_000)
    FakeEventSource.last.refuse()
    expect(isInterrupted).toBe(true)
    vi.advanceTimersByTime(2_000)
    FakeEventSource.last.open()
    expect(resync).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(3_000)
    expect(isInterrupted).toBe(false)
  })

  test('the notice stays while streams end again at once', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.open()
    FakeEventSource.last.refuse()
    for (let i = 0; i < 20; i++) {
      const before = FakeEventSource.opened.length
      while (FakeEventSource.opened.length === before) vi.advanceTimersByTime(500)
      FakeEventSource.last.open()
      vi.advanceTimersByTime(1_500)
      FakeEventSource.last.interrupt()
      vi.advanceTimersByTime(1_000)
      FakeEventSource.last.refuse()
    }
    expect(noticeChanges).toBe(1)
    expect(isInterrupted).toBe(true)
    // It asks less and less often.
    const before = FakeEventSource.opened.length
    vi.advanceTimersByTime(29_000)
    expect(FakeEventSource.opened).toHaveLength(before)
  })

  test('says so within 15 s when connections are refused, which the browser retries itself', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.open()
    for (let i = 0; i < 3; i++) {
      FakeEventSource.last.interrupt()
      vi.advanceTimersByTime(3_000)
    }
    expect(noticeChanges).toBe(0)
    vi.advanceTimersByTime(3_000)
    expect(isInterrupted).toBe(true)

    FakeEventSource.last.open()
    vi.advanceTimersByTime(3_000)
    expect(isInterrupted).toBe(false)
    expect(FakeEventSource.opened).toHaveLength(1)
  })

  test('an answer without events does not count as running', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.refuse()
    vi.advanceTimersByTime(1_000)
    FakeEventSource.last.dispatchEvent(new Event('open')) // a proxy that keeps the body back
    expect(isInterrupted).toBe(true)
    expect(resync).not.toHaveBeenCalled()
  })

  test('connects again at once when the network is back', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.open()
    page.dispatchEvent(new Event('online'))
    expect(FakeEventSource.opened).toHaveLength(2)
    FakeEventSource.last.open()
    expect(resync).toHaveBeenCalledOnce()
  })

  test('connects again when the tab is shown, if the stream is late or off', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.open()
    const show = (): void => {
      doc.visibilityState = 'hidden'
      doc.dispatchEvent(new Event('visibilitychange'))
      doc.visibilityState = 'visible'
      doc.dispatchEvent(new Event('visibilitychange'))
    }
    vi.advanceTimersByTime(15_000)
    show()
    expect(FakeEventSource.opened).toHaveLength(1)
    vi.advanceTimersByTime(6_000)
    show()
    expect(FakeEventSource.opened).toHaveLength(2)

    FakeEventSource.last.refuse()
    show()
    expect(FakeEventSource.opened).toHaveLength(3)
    vi.advanceTimersByTime(2_000) // the attempt that was planned is gone
    expect(FakeEventSource.opened).toHaveLength(3)
  })

  test('a revoked session loads the page again, unless a listener has something to show', () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { reload })
    subscribe('jobs:changed')
    FakeEventSource.last.open()
    FakeEventSource.last.send('session:revoked', { reason: 'session-invalid' })
    vi.advanceTimersByTime(1_000)
    expect(reload).toHaveBeenCalledOnce()

    page.addEventListener(SESSION_ENDED_DOM_EVENT, (event) => event.preventDefault(), {
      once: true
    })
    subscribe('import:progress')
    FakeEventSource.last.open()
    FakeEventSource.last.send('session:revoked', { reason: 'revoked' })
    vi.advanceTimersByTime(1_000)
    expect(reload).toHaveBeenCalledOnce()
  })

  test('asks whether the session is over when the server refuses the stream', () => {
    subscribe('jobs:changed')
    FakeEventSource.last.open()
    FakeEventSource.last.interrupt()
    expect(httpInvoke).not.toHaveBeenCalled()
    FakeEventSource.last.refuse()
    expect(httpInvoke).toHaveBeenCalledExactlyOnceWith('auth', 'currentUser', [])
  })

  test('stays closed after a revocation until somebody subscribes again', () => {
    const jobs = subscribe('jobs:changed')
    FakeEventSource.last.open()
    FakeEventSource.last.send('session:revoked', { reason: 'revoked' })
    page.dispatchEvent(new Event('online'))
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
