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
 *   makes the browser give up. We then open a new connection ourselves, with
 *   backoff, and ask listeners to re-poll: nothing is replayed to it.
 * - `session:revoked` (logout, deactivation, password reset) is final. Only a
 *   new subscriber, which there is after the next login, connects again.
 */
import { EVENTS_RESYNC_DOM_EVENT } from '../../shared/ipc/domains/jobs'
import { API_BASE } from './transport'

const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 60_000

interface Subscription {
  type: string
  listener: EventListener
}

const subscriptions = new Set<Subscription>()
let source: EventSource | null = null
let retryTimer: ReturnType<typeof setTimeout> | undefined
let failures = 0

function requestResync(): void {
  window.dispatchEvent(new CustomEvent(EVENTS_RESYNC_DOM_EVENT))
}

function connect(): void {
  retryTimer = undefined
  const opened = new EventSource(`${API_BASE}/events`, { withCredentials: true })
  source = opened
  opened.addEventListener('open', () => {
    if (failures > 0) requestResync()
    failures = 0
  })
  opened.addEventListener('events:resync', requestResync)
  opened.addEventListener('session:revoked', disconnect)
  opened.addEventListener('error', () => {
    if (opened.readyState !== EventSource.CLOSED || source !== opened) return
    disconnect()
    failures += 1
    const delay = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS)
    // Spread out: every open tab loses its stream in the same restart.
    retryTimer = setTimeout(connect, delay * (0.5 + Math.random() / 2))
  })
  for (const { type, listener } of subscriptions) opened.addEventListener(type, listener)
}

function disconnect(): void {
  clearTimeout(retryTimer)
  retryTimer = undefined
  source?.close()
  source = null
}

export function subscribeWebEvent<T>(type: string, callback: (payload: T) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {}

  const listener = ((event: MessageEvent<string>): void => {
    callback(JSON.parse(event.data) as T)
  }) as EventListener
  const subscription: Subscription = { type, listener }
  subscriptions.add(subscription)
  source?.addEventListener(type, listener)
  if (source === null && retryTimer === undefined) connect()

  return () => {
    if (!subscriptions.delete(subscription)) return
    source?.removeEventListener(type, listener)
    if (subscriptions.size === 0) {
      failures = 0
      disconnect()
    }
  }
}
