/**
 * Server-sent events for web mode (`GET /api/events`).
 *
 * Events are hints on top of pollable APIs (parity spec §4.5, Limin L10):
 *
 * - Every event carries an `id:` (`<bootId>.<seq>`), and a stream starts with
 *   the current one. A bounded in-memory ring lets a reconnecting `EventSource`
 *   resume via `Last-Event-ID`; when the gap cannot be filled (server restart,
 *   ring overflow) the stream sends `events:resync` so clients re-poll.
 * - A heartbeat event every 15 s keeps proxies from idling the stream out, and
 *   tells the page that the connection is alive.
 * - On every heartbeat the stream re-validates its session against the live
 *   user row (deactivation, password reset, role change). An invalid session,
 *   a logout of the same browser session (`closeSession`) or an admin action
 *   on the user (`closeUser`) ends the stream with `session:revoked`.
 * - A stream that ends without `session:revoked` invites the browser to come
 *   back: after the user's own password change (`reopenSession`, the new cookie
 *   is checked on reconnect) and at server shutdown (`closeAll`).
 * - Audience: an event goes to one user, to one user plus every admin (job
 *   snapshots: admins see all jobs), or to everyone signed in. Admin status is
 *   re-read on revalidation, so a demoted admin stops receiving other users'
 *   jobs.
 * - Hints to everyone that shared rows changed (`publishHint`) can come in any
 *   number, so they have a ring of their own: they never push another event out
 *   of the replay. When hints themselves are lost, one of each type that covers
 *   all of that type takes their place, and nobody needs a resync.
 */
import { randomBytes } from 'node:crypto'

import type { FastifyInstance, FastifyRequest } from 'fastify'

import { EVENTS_HEARTBEAT } from '../../shared/ipc/domains/jobs'
import { ErrorCode } from '../../shared/types/errors'

export interface WebEvent {
  id: string
  type: string
  payload: unknown
}

export interface EventViewer {
  userId: number
  role: string
  /** Browser-session id (see auth.ts); lets logout close only its own streams. */
  sid?: string
}

interface StoredEvent extends WebEvent {
  seq: number
  userId: number | undefined
  admins: boolean
  broadcast?: boolean
}

/** Why the hub ends a stream; only `revoked` tells the browser to stay away. */
export type StreamCloseReason = 'revoked' | 'reopen' | 'shutdown'

interface Subscription {
  viewer: EventViewer
  listener: (event: WebEvent) => void
  close: (reason: StreamCloseReason) => void
}

export const EVENT_RESYNC = 'events:resync'
export const EVENT_SESSION_REVOKED = 'session:revoked'
export const MAX_EVENT_BUFFER_BYTES = 1024 * 1024
const DEFAULT_RING_SIZE = 1000

/** The latest events of one kind, and where the ones before them ended. */
interface EventRing {
  events: StoredEvent[]
  /** Sequence number of the newest event that is no longer kept. */
  lostUpTo: number
}

export class WebEventHub {
  readonly bootId = randomBytes(6).toString('hex')
  private seq = 0
  private readonly ring: EventRing = { events: [], lostUpTo: 0 }
  private readonly hints: EventRing = { events: [], lostUpTo: 0 }
  /** For each type of hint, the payload that covers every hint of that type. */
  private readonly coveringHints = new Map<string, unknown>()
  private readonly subscriptions = new Set<Subscription>()

  constructor(private readonly ringSize = DEFAULT_RING_SIZE) {}

  /**
   * Subscribe a stream. `close` is invoked when the hub ends the subscription;
   * the returned function unsubscribes.
   */
  subscribe(
    viewer: EventViewer,
    listener: (event: WebEvent) => void,
    close: (reason: StreamCloseReason) => void = () => undefined
  ): () => void {
    const subscription: Subscription = { viewer, listener, close }
    this.subscriptions.add(subscription)
    return () => {
      this.subscriptions.delete(subscription)
    }
  }

  /** Event for one user, or broadcast to all if userId is undefined. */
  publish(userId: number | undefined, type: string, payload: unknown): void {
    this.emit(this.ring, {
      userId,
      admins: false,
      type,
      payload,
      broadcast: userId === undefined
    })
  }

  /**
   * Tells everyone signed in that shared rows changed. `coveringAll` stands in
   * for hints of this type that a reconnecting stream missed and that are no
   * longer kept.
   */
  publishHint(type: string, payload: unknown, coveringAll: unknown): void {
    this.coveringHints.set(type, coveringAll)
    this.emit(this.hints, { userId: undefined, admins: false, type, payload, broadcast: true })
  }

  /** Event for one user (if any) and every admin. */
  publishToUserAndAdmins(userId: number | undefined, type: string, payload: unknown): void {
    this.emit(this.ring, { userId, admins: true, type, payload })
  }

  /**
   * Events after `lastEventId` visible to `viewer`, or `undefined` when the
   * gap cannot be replayed (other boot, unparsable id, already evicted).
   */
  replaySince(lastEventId: string, viewer: EventViewer): WebEvent[] | undefined {
    const [boot, rawSeq] = lastEventId.split('.', 2)
    const seq = Number(rawSeq)
    if (boot !== this.bootId || !Number.isInteger(seq) || seq < 0 || seq > this.seq) {
      return undefined
    }
    if (seq < this.ring.lostUpTo) return undefined
    const { lostUpTo } = this.hints
    const lostHints =
      seq < lostUpTo
        ? [...this.coveringHints].map(([type, payload]) => ({
            type,
            payload,
            seq: lostUpTo,
            id: `${this.bootId}.${lostUpTo}`
          }))
        : []
    const kept = [...this.ring.events, ...this.hints.events].filter(
      (event) => event.seq > seq && visibleTo(event, viewer)
    )
    return [...lostHints, ...kept]
      .sort((a, b) => a.seq - b.seq)
      .map(({ id, type, payload }) => ({ id, type, payload }))
  }

  /** Where a stream opened now starts: nothing up to here is missing from it. */
  currentId(): string {
    return `${this.bootId}.${this.seq}`
  }

  /** Close every stream opened by one browser session (logout). */
  closeSession(sid: string | undefined): void {
    if (sid === undefined) return
    this.closeWhere((viewer) => viewer.sid === sid, 'revoked')
  }

  /**
   * End the streams of one browser session so that they reconnect with its
   * current cookie. A copy of the old cookie does not get back in.
   */
  reopenSession(sid: string | undefined): void {
    if (sid === undefined) return
    this.closeWhere((viewer) => viewer.sid === sid, 'reopen')
  }

  /** Close every stream of a user (deactivated, password reset, role change). */
  closeUser(userId: number): void {
    this.closeWhere((viewer) => viewer.userId === userId, 'revoked')
  }

  /** End every stream (server shutdown): an open one would keep the server from closing. */
  closeAll(): void {
    this.closeWhere(() => true, 'shutdown')
  }

  subscriberCount(): number {
    return this.subscriptions.size
  }

  private closeWhere(predicate: (viewer: EventViewer) => boolean, reason: StreamCloseReason): void {
    for (const subscription of [...this.subscriptions]) {
      if (!predicate(subscription.viewer)) continue
      this.subscriptions.delete(subscription)
      subscription.close(reason)
    }
  }

  private emit(ring: EventRing, event: Omit<StoredEvent, 'id' | 'seq'>): void {
    this.seq += 1
    const stored: StoredEvent = { ...event, seq: this.seq, id: `${this.bootId}.${this.seq}` }
    ring.events.push(stored)
    if (ring.events.length > this.ringSize) ring.lostUpTo = ring.events.shift()!.seq
    const wire: WebEvent = { id: stored.id, type: stored.type, payload: stored.payload }
    for (const subscription of this.subscriptions) {
      if (visibleTo(stored, subscription.viewer)) subscription.listener(wire)
    }
  }
}

function visibleTo(event: StoredEvent, viewer: EventViewer): boolean {
  if (event.broadcast === true) return true
  if (event.userId !== undefined && event.userId === viewer.userId) return true
  return event.admins && viewer.role === 'admin'
}

export interface EventStreamOptions {
  /**
   * Re-check the stream's session. Returns the current role, or `undefined`
   * when the session is no longer valid. Called on every heartbeat.
   */
  revalidate: (
    request: FastifyRequest,
    streamOpenedAt?: number
  ) => Promise<{ role: string } | undefined>
  heartbeatMs?: number
  maxStreamsPerUser?: number
  maxTotalStreams?: number
}

const DEFAULT_HEARTBEAT_MS = 15_000
/** Ends that are final for the browser: it is sent `session:revoked`. */
const REVOKED_REASONS: ReadonlySet<string> = new Set(['revoked', 'session-invalid'])
/** One per open tab, on all of a user's computers; without a stream, a tab misses changes. */
const DEFAULT_MAX_STREAMS_PER_USER = 24
const DEFAULT_MAX_TOTAL_STREAMS = 500

function lastEventIdOf(request: FastifyRequest): string | undefined {
  const header = request.headers['last-event-id']
  const value = Array.isArray(header) ? header[0] : header
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 64) : undefined
}

function formatEvent(event: WebEvent): string {
  const id = event.id === '' ? '' : `id: ${event.id}\n`
  return `${id}event: ${event.type}\ndata: ${JSON.stringify(event.payload ?? null)}\n\n`
}

export function registerEventStream(
  app: FastifyInstance,
  events: WebEventHub,
  options: EventStreamOptions
): void {
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const maxStreamsPerUser = options.maxStreamsPerUser ?? DEFAULT_MAX_STREAMS_PER_USER
  const maxTotalStreams = options.maxTotalStreams ?? DEFAULT_MAX_TOTAL_STREAMS
  const activeByUser = new Map<number, number>()
  let activeTotal = 0

  app.get('/api/events', { schema: { hide: true } }, async (request, reply) => {
    const user = request.session.user
    if (user === undefined) {
      reply.code(401)
      return { code: ErrorCode.UNAUTHENTICATED, message: 'authentication required' }
    }
    if (request.session.mustChangePassword === true) {
      reply.code(403)
      return {
        code: ErrorCode.UNKNOWN,
        message: 'password-rotation-required',
        userMessage: 'Your password must be changed before any other action.'
      }
    }

    const userCount = activeByUser.get(user.id) ?? 0
    if (userCount >= maxStreamsPerUser || activeTotal >= maxTotalStreams) {
      reply.code(429)
      return {
        code: ErrorCode.UNKNOWN,
        message: 'too-many-event-streams',
        userMessage: 'Too many active event streams.'
      }
    }
    activeByUser.set(user.id, userCount + 1)
    activeTotal += 1

    const openedAt = Date.now()
    const viewer: EventViewer = { userId: user.id, role: user.role, sid: request.session.sid }
    reply.hijack()
    const out = reply.raw
    out.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    })

    let ended = false
    const timers: NodeJS.Timeout[] = []
    let unsubscribe: () => void = () => undefined
    const end = (reason?: string): void => {
      if (ended) return
      ended = true
      activeTotal = Math.max(0, activeTotal - 1)
      const remaining = (activeByUser.get(user.id) ?? 1) - 1
      if (remaining <= 0) activeByUser.delete(user.id)
      else activeByUser.set(user.id, remaining)
      for (const timer of timers) clearInterval(timer)
      unsubscribe()
      if (reason === 'stalled') {
        out.destroy()
        return
      }
      if (REVOKED_REASONS.has(reason ?? '') && !out.writableEnded) {
        out.write(`event: ${EVENT_SESSION_REVOKED}\ndata: ${JSON.stringify({ reason })}\n\n`)
      }
      if (!out.writableEnded) {
        out.end()
      }
      // The keep-alive socket would hold the closing server open.
      if (reason === 'shutdown') out.socket?.destroySoon()
    }

    const safeWrite = (chunk: string): boolean => {
      if (ended || out.writableEnded) return false
      const ok = out.write(chunk)
      if (out.writableLength > MAX_EVENT_BUFFER_BYTES) {
        request.log.warn(
          { event: 'event-stream', userId: viewer.userId },
          'event stream write exceeded buffer, dropping stalled client'
        )
        end('stalled')
        return false
      }
      return ok
    }

    // A named event: browsers do not tell the page of a comment. It has no id, so
    // that it does not move Last-Event-ID.
    const heartbeat = (): boolean =>
      safeWrite(formatEvent({ id: '', type: EVENTS_HEARTBEAT, payload: Date.now() }))

    safeWrite('retry: 3000\n: connected\n\n')
    heartbeat()

    const lastEventId = lastEventIdOf(request)
    if (lastEventId !== undefined) {
      const missed = events.replaySince(lastEventId, viewer)
      if (missed === undefined) safeWrite(formatEvent({ id: '', type: EVENT_RESYNC, payload: {} }))
      else {
        for (const event of missed) {
          safeWrite(formatEvent(event))
          if (ended) break
        }
      }
    }

    // An id without data moves the browser's Last-Event-ID and fires no event. A
    // stream that ends before its first event then resumes here as well.
    safeWrite(`id: ${events.currentId()}\n\n`)

    unsubscribe = events.subscribe(
      viewer,
      (event) => {
        if (!ended) safeWrite(formatEvent(event))
      },
      (reason) => end(reason)
    )

    let revalidating = false
    const timer = setInterval(() => {
      heartbeat()
      if (ended || revalidating) return
      revalidating = true
      options
        .revalidate(request, openedAt)
        .then((live) => {
          if (live === undefined) end('session-invalid')
          else viewer.role = live.role
        })
        .catch((err: unknown) => {
          request.log.warn({ err }, 'event stream: session revalidation failed')
        })
        .finally(() => {
          revalidating = false
        })
    }, heartbeatMs)
    timer.unref()
    timers.push(timer)

    request.raw.on('close', () => end())
  })
}
