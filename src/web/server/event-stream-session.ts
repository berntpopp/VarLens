import type { FastifyRequest } from 'fastify'

import type { PostgresWebAuthService } from '../auth/PostgresWebAuthService'
import { PlatformIdentityRevokedError, type PlatformIdentityService } from './platform-identity'
import type { SessionRevocations } from './session-revocation'

const SESSION_MAX_AGE_MS = 4 * 60 * 60 * 1000

/**
 * Periodic re-check of an open SSE stream's session — the same rules the
 * auth preHandler applies to every API request (auth.ts), evaluated against
 * the session snapshot the stream was opened with:
 *
 * - the 4-hour absolute session lifetime has not elapsed;
 * - the browser session was logged out (revoked sid);
 * - in platform mode, platform entitlement & role are re-verified via PlatformIdentityService;
 * - in local mode, the user is active, password has not changed, and password rotation is not pending.
 *
 * Returns the live role (so a demoted admin stops receiving other users'
 * job events) or `undefined` to close the stream.
 */
export async function revalidateStreamSession(
  request: FastifyRequest,
  authService: Pick<PostgresWebAuthService, 'getSessionUser'>,
  revocations: Pick<SessionRevocations, 'isRevoked'>,
  platformIdentity?: Pick<PlatformIdentityService, 'resolveSessionUser'>,
  streamOpenedAt?: number
): Promise<{ role: string } | undefined> {
  const sessionUser = request.session.user
  if (sessionUser === undefined) return undefined
  if (revocations.isRevoked(request.session.sid)) return undefined

  const issuedAt = request.session.issuedAt ?? streamOpenedAt
  if (issuedAt !== undefined && Date.now() - issuedAt >= SESSION_MAX_AGE_MS) {
    return undefined
  }

  if (request.session.authMode === 'platform') {
    if (platformIdentity === undefined) return undefined
    try {
      const platformUser = await platformIdentity.resolveSessionUser(
        authService as PostgresWebAuthService,
        sessionUser.username
      )
      if (platformUser.id !== sessionUser.id) return undefined
      return { role: platformUser.role }
    } catch (error) {
      if (error instanceof PlatformIdentityRevokedError) return undefined
      throw error
    }
  }

  if (platformIdentity !== undefined) return undefined
  if (request.session.mustChangePassword === true) return undefined

  const live = await authService.getSessionUser(sessionUser.username)
  if (live === undefined || live.id !== sessionUser.id || live.is_active !== 1) return undefined
  if (live.must_change_password === 1) return undefined
  if (live.password_changed_at !== sessionUser.passwordChangedAt) {
    return undefined
  }
  return { role: live.role }
}
