import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { revalidateStreamSession } from '../../src/web/server/event-stream-session'
import { PlatformIdentityRevokedError } from '../../src/web/server/platform-identity'
import { registerEventStream, WebEventHub } from '../../src/web/server/events'
import { registerPageGate } from '../../src/web/server/page-gate'
import { UserLookupCache } from '../../src/web/auth/user-lookup-cache'
import { buildAuditLogOverrides } from '../../src/web/server/routes/audit-log'
import { buildAuthOverrides } from '../../src/web/server/routes/auth'
import { SessionRevocations } from '../../src/web/server/session-revocation'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

describe('Domain 3 web server & auth security regression suite', () => {
  it('Finding 21: revalidateStreamSession enforces platform entitlement revocation, role demotion, and 4h expiry', async () => {
    const revocations = { isRevoked: () => false }
    const authService = {
      getSessionUser: vi.fn(async () => ({
        id: 1,
        username: 'alice',
        role: 'admin',
        is_active: 1,
        must_change_password: 0,
        password_changed_at: '2026-01-01T00:00:00Z'
      }))
    }
    const req = {
      session: {
        user: { id: 1, username: 'alice', role: 'admin', passwordChangedAt: null },
        authMode: 'platform' as const,
        sid: 'sid-1',
        issuedAt: Date.now()
      }
    } as never

    // Platform role demoted to viewer (even though local DB has admin)
    const demoted = await revalidateStreamSession(req, authService, revocations, {
      resolveSessionUser: async () => ({
        id: 1,
        username: 'alice',
        role: 'viewer',
        passwordChangedAt: null
      })
    })
    expect(demoted).toEqual({ role: 'viewer' })

    // Platform entitlement revoked
    const revoked = await revalidateStreamSession(req, authService, revocations, {
      resolveSessionUser: async () => {
        throw new PlatformIdentityRevokedError('entitlement removed')
      }
    })
    expect(revoked).toBeUndefined()

    // 4h absolute expiry elapsed
    const expiredReq = {
      session: {
        user: {
          id: 1,
          username: 'alice',
          role: 'admin',
          passwordChangedAt: '2026-01-01T00:00:00Z'
        },
        authMode: 'local' as const,
        sid: 'sid-2',
        issuedAt: Date.now() - 4 * 60 * 60 * 1000 - 1000
      }
    } as never
    expect(await revalidateStreamSession(expiredReq, authService, revocations)).toBeUndefined()
  })

  it('Finding 22: mustChangePassword blocks /api/events and redirects SPA page gate to /login', async () => {
    const app = Fastify()
    app.decorateRequest('session', null as never)
    app.addHook('onRequest', async (request) => {
      ;(request as unknown as { session: unknown }).session = {
        user: { id: 1, username: 'alice', role: 'admin', passwordChangedAt: null },
        mustChangePassword: true,
        delete: vi.fn()
      }
    })
    registerPageGate(app, { appPathPrefix: '' })
    registerEventStream(app, new WebEventHub(), { revalidate: async () => ({ role: 'admin' }) })
    app.get('/', async () => 'spa')

    try {
      const sseRes = await app.inject({ method: 'GET', url: '/api/events' })
      expect(sseRes.statusCode).toBe(403)
      expect(sseRes.json().message).toBe('password-rotation-required')

      const pageRes = await app.inject({ method: 'GET', url: '/' })
      expect(pageRes.statusCode).toBe(302)
      expect(pageRes.headers.location).toContain('/login')
    } finally {
      await app.close()
    }
  })

  it('Finding 25: audit:getByEntity skips auditBuffer.flush for viewers and audit:query validates filter limit', async () => {
    const overrides = buildAuditLogOverrides()
    const flush = vi.fn(async () => undefined)
    const execute = vi.fn(async () => [])
    const deps = {
      auditBuffer: { flush },
      session: { getReadExecutor: () => ({ execute }) }
    } as never
    const reply = { code: vi.fn() } as never

    await overrides['audit:getByEntity'].handle(
      ['1:100:A:G'],
      { session: { user: { id: 2, username: 'v', role: 'viewer' } } } as never,
      reply,
      deps
    )
    expect(flush).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledWith({
      type: 'audit:getByEntity',
      params: ['1:100:A:G', { entityTypes: ['variant_annotation', 'case_variant_annotation'] }]
    })

    execute.mockClear()
    await overrides['audit:getByEntity'].handle(
      ['1:100:A:G'],
      { session: { user: { id: 1, username: 'a', role: 'admin' } } } as never,
      reply,
      deps
    )
    expect(flush).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith({
      type: 'audit:getByEntity',
      params: ['1:100:A:G']
    })

    const badLimit = await overrides['audit:query'].handle(
      [{ limit: 999_999 }],
      { session: { user: { id: 1, username: 'a', role: 'admin' } } } as never,
      reply,
      deps
    )
    expect(reply.code).toHaveBeenCalledWith(400)
    expect(badLimit).toEqual({ error: 'invalid-audit-filter' })
  })

  it('Finding 28: UserLookupCache.invalidate does not leak entries for unknown keys', async () => {
    const cache = new UserLookupCache<string>({ ttlMs: 5000, maxEntries: 10 })
    for (let i = 0; i < 5000; i++) {
      cache.invalidate(`nonexistent-${i}`)
    }
    const internal = cache as unknown as {
      entries: Map<string, unknown>
      inFlight: Map<string, unknown>
    }
    expect(internal.entries.size).toBe(0)
    expect(internal.inFlight.size).toBe(0)
  })

  it('Finding 30: SessionRevocations.revokeAsync persists asynchronously, coalesces concurrent revokes, and never clobbers sync revokes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-revoc-async-'))
    const filePath = join(dir, 'revocations.json')
    try {
      const r1 = new SessionRevocations(60_000, 10, () => 1000, filePath)
      const p1 = r1.revokeAsync('sid-async-1')
      const p2 = r1.revokeAsync('sid-async-2')
      // Interleave a synchronous revoke while async writes are in flight
      r1.revoke('sid-sync-3')
      await Promise.all([p1, p2])

      expect(r1.isRevoked('sid-async-1')).toBe(true)
      expect(r1.isRevoked('sid-async-2')).toBe(true)
      expect(r1.isRevoked('sid-sync-3')).toBe(true)

      const r2 = new SessionRevocations(60_000, 10, () => 1000, filePath)
      expect(r2.isRevoked('sid-async-1')).toBe(true)
      expect(r2.isRevoked('sid-async-2')).toBe(true)
      expect(r2.isRevoked('sid-sync-3')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Finding 21 follow-up: auth:login stamps a fresh issuedAt so re-login overwrites an aged session timestamp', async () => {
    const overrides = buildAuthOverrides()
    const staleIssuedAt = Date.now() - 5 * 60 * 60 * 1000
    const session: Record<string, unknown> = {
      sid: 'old-sid',
      issuedAt: staleIssuedAt
    }
    const before = Date.now()
    const result = await overrides['auth:login'].handle(
      ['alice', 'Secret123!'],
      { session } as never,
      { code: vi.fn() } as never,
      {
        authService: {
          authenticate: vi.fn(async () => ({
            success: true,
            mustChangePassword: false,
            user: {
              id: 7,
              username: 'alice',
              role: 'admin',
              password_changed_at: '2026-01-01T00:00:00Z'
            }
          }))
        },
        session: {
          getWriteExecutor: () => ({ execute: vi.fn(async () => undefined) })
        },
        metrics: undefined
      } as never
    )
    const after = Date.now()

    expect(result).toMatchObject({ success: true })
    expect(session.sid).not.toBe('old-sid')
    expect(typeof session.issuedAt).toBe('number')
    expect(session.issuedAt as number).toBeGreaterThanOrEqual(before)
    expect(session.issuedAt as number).toBeLessThanOrEqual(after)
  })
})
