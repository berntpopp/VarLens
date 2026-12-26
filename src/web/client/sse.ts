/**
 * Server-sent event bridge for web-mode `on*` subscriptions. One shared
 * EventSource serves every subscriber and closes with the last one.
 *
 * Subscribers belong to this module, not to a connection, so a new connection
 * carries all of them:
 *
 * - While the browser reconnects on its own it sends `Last-Event-ID` and the
 *   server replays what was missed; `events:resync` means it could not.
 * - Any answer other than an event stream (a proxy's 502 during a deploy, 429)
 *   makes the browser give up, and a connection that died without a word (sleep,
 *   another network, a proxy) it does not even notice. The server sends a
 *   heartbeat every 15 s, so silence tells. We then open a new connection
 *   ourselves, with backoff, and ask listeners to re-poll: nothing is replayed to
 *   it. The user is told that live updates are off until a stream has held.
 * - `session:revoked` (logout, expiry, deactivation, password reset) is final: the
 *   page is loaded again (`sessionEnded`). A session that ended, or passed to another
 *   user, while there was no stream shows in a refused one, for which the browser gives
 *   no reason: we ask.
 */
import {
  EVENTS_HEARTBEAT,
  EVENTS_INTERRUPTED_DOM_EVENT,
  EVENTS_RESYNC_DOM_EVENT
} from '../../shared/ipc/domains/jobs'
import { pageUserQuery } from './page-user'
import { sessionEnded } from './session-ended'
import { API_BASE, httpInvoke } from './transport'

const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 60_000
/** Three heartbeats. */
const SILENCE_MS = 45_000
/** Back at the tab, one missing heartbeat is enough. */
const LATE_MS = 20_000
/** The browser tries again by itself, but the user is told once that took so long. */
const LOST_MS = 10_000
/** A stream that held so long runs again; one that ends sooner is a further failure. */
const STEADY_MS = 3_000
/** A sign-out closes the streams just before it takes effect; its own tab leaves by itself. */
const SESSION_ENDED_MS = 1_000

interface Subscription {
  type: string
  listener: EventListener
}

const subscriptions = new Set<Subscription>()
let source: EventSource | null = null
let retryTimer: ReturnType<typeof setTimeout> | undefined
let silenceTimer: ReturnType<typeof setTimeout> | undefined
let lostTimer: ReturnType<typeof setTimeout> | undefined
let steadyTimer: ReturnType<typeof setTimeout> | undefined
let failures = 0
/** As the user was last told. */
let isInterrupted = false
/** When the stream last gave a sign of life, or was opened. */
let heardAt = 0
/** A connection ended without a replay: what it missed is read once there is another. */
let isResyncDue = false

function requestResync(): void {
  window.dispatchEvent(new CustomEvent(EVENTS_RESYNC_DOM_EVENT))
}

function tellInterrupted(isOff: boolean): void {
  if (isInterrupted === isOff) return
  isInterrupted = isOff
  window.dispatchEvent(new CustomEvent(EVENTS_INTERRUPTED_DOM_EVENT, { detail: isInterrupted }))
}

function expectHeartbeat(): void {
  heardAt = Date.now()
  clearTimeout(silenceTimer)
  silenceTimer = setTimeout(retryLater, SILENCE_MS)
}

/** Every event that comes with a connection is preceded by a heartbeat. */
function heard(): void {
  expectHeartbeat()
  clearTimeout(lostTimer)
  lostTimer = undefined
  steadyTimer ??= setTimeout(() => {
    failures = 0
    tellInterrupted(false)
  }, STEADY_MS)
  if (!isResyncDue) return
  isResyncDue = false
  requestResync()
}

function connect(): void {
  disconnect()
  expectHeartbeat()
  const opened = new EventSource(`${API_BASE}/events${pageUserQuery()}`, { withCredentials: true })
  source = opened
  opened.addEventListener(EVENTS_HEARTBEAT, heard)
  opened.addEventListener('events:resync', requestResync)
  opened.addEventListener('session:revoked', () => {
    disconnect()
    isResyncDue = true
    setTimeout(sessionEnded, SESSION_ENDED_MS)
  })
  opened.addEventListener('error', () => {
    if (source !== opened) return
    clearSteadyTimer()
    if (opened.readyState !== EventSource.CLOSED) {
      lostTimer ??= setTimeout(() => tellInterrupted(true), LOST_MS)
      return
    }
    retryLater()
    // The transport notices an ended session; any other failure is that of the stream.
    httpInvoke('auth', 'currentUser', []).catch(() => undefined)
  })
  for (const { type, listener } of subscriptions) opened.addEventListener(type, listener)
}

function retryLater(): void {
  disconnect()
  isResyncDue = true
  tellInterrupted(true)
  failures += 1
  const delay = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS)
  // Spread out: every open tab loses its stream in the same restart.
  retryTimer = setTimeout(connect, delay * (0.5 + Math.random() / 2))
}

function clearSteadyTimer(): void {
  clearTimeout(steadyTimer)
  steadyTimer = undefined
}

function disconnect(): void {
  clearTimeout(retryTimer)
  clearTimeout(silenceTimer)
  clearTimeout(lostTimer)
  clearSteadyTimer()
  retryTimer = lostTimer = undefined
  source?.close()
  source = null
}

/** Does not wait for the next attempt, nor for the silence to be noticed. */
function reconnect(): void {
  if (source === null && retryTimer === undefined) return // ended, or never begun
  isResyncDue = true
  connect()
}
const onVisible = (): void => {
  if (document.visibilityState !== 'visible') return
  if (retryTimer !== undefined || Date.now() - heardAt > LATE_MS) reconnect()
}

export function subscribeWebEvent<T>(type: string, callback: (payload: T) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {}

  const listener = ((event: MessageEvent<string>): void => {
    callback(JSON.parse(event.data) as T)
  }) as EventListener
  const subscription: Subscription = { type, listener }
  if (subscriptions.size === 0) {
    window.addEventListener('online', reconnect)
    document.addEventListener('visibilitychange', onVisible)
  }
  subscriptions.add(subscription)
  source?.addEventListener(type, listener)
  if (source === null && retryTimer === undefined) connect()

  return () => {
    if (!subscriptions.delete(subscription)) return
    source?.removeEventListener(type, listener)
    if (subscriptions.size > 0) return
    disconnect()
    window.removeEventListener('online', reconnect)
    document.removeEventListener('visibilitychange', onVisible)
    failures = 0
    isResyncDue = false
    tellInterrupted(false)
  }
}
