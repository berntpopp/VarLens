/**
 * Audit-row writers for the web server. WHICH operations are audited is not
 * decided here: the security map (security/operation-security-map.ts) gives
 * every operation an audit rule, and `secure()` calls these writers.
 * The actor comes from the request context when one is active.
 */
import { setTimeout } from 'node:timers/promises'

import type { FastifyBaseLogger } from 'fastify'

import type { AuditAppendParams } from '../../main/storage/audit-log-types'
import type { StorageWriteTask } from '../../main/storage/write-executor'
import type { AuditActionType, AuditEntityType } from '../../shared/types/database'
import type { UserRole } from '../../shared/auth/auth-constants'
import { auditActorName } from '../../main/security/request-context'
import type { DispatcherDeps } from './routes/types'
import type { AuditTarget } from './security/audit-targets'

interface WebAuditEvent {
  action_type: AuditActionType
  entity_type: AuditEntityType
  entity_key: string
  user_name?: string | null
  new_value?: unknown
  metadata?: unknown
}

async function appendRow(deps: DispatcherDeps, row: AuditAppendParams): Promise<void> {
  await deps.session
    .getWriteExecutor()
    .execute({ type: 'audit:append', params: [row] } satisfies StorageWriteTask)
}

async function appendWebAudit(deps: DispatcherDeps, event: WebAuditEvent): Promise<void> {
  await appendRow(deps, {
    action_type: event.action_type,
    entity_type: event.entity_type,
    entity_key: event.entity_key,
    old_value: null,
    new_value: event.new_value,
    user_name: event.user_name ?? null,
    metadata: event.metadata
  })
}

export async function recordAuthAudit(
  deps: DispatcherDeps,
  params: {
    action_type: Extract<
      AuditActionType,
      | 'auth_login_success'
      | 'auth_login_failure'
      | 'auth_logout'
      | 'auth_password_change'
      | 'auth_password_reset'
      | 'auth_user_deactivate'
    >
    username: string
    actor?: string | null
    role?: UserRole | string | null
    success: boolean
    reason?: string
    mustChangePassword?: boolean
  }
): Promise<void> {
  const isPublicLoginFailure = params.action_type === 'auth_login_failure'
  await appendWebAudit(deps, {
    action_type: params.action_type,
    entity_type: 'user_account',
    entity_key: isPublicLoginFailure ? 'login-attempt' : params.username,
    user_name: isPublicLoginFailure ? null : (params.actor ?? params.username),
    new_value: {
      success: params.success,
      ...(params.role !== undefined && params.role !== null ? { role: params.role } : {}),
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
      ...(params.mustChangePassword !== undefined
        ? { must_change_password: params.mustChangePassword }
        : {})
    },
    metadata: { source: 'web-auth' }
  })
}

/**
 * Audit admin user-management mutations that have no dedicated
 * `auth_*` action type (create / role change / re-activate). Uses the
 * generic `api_write` action on the `user_account` entity so no audit
 * CHECK-constraint migration is needed; `method` disambiguates.
 */
export async function recordUserAdminAudit(
  deps: DispatcherDeps,
  params: { method: string; username: string; actor: string; role?: UserRole }
): Promise<void> {
  await appendWebAudit(deps, {
    action_type: 'api_write',
    entity_type: 'user_account',
    entity_key: params.username,
    user_name: params.actor,
    new_value: {
      success: true,
      method: `auth:${params.method}`,
      ...(params.role !== undefined ? { role: params.role } : {})
    },
    metadata: { source: 'web-auth-admin' }
  })
}

interface ApiCallAudit {
  key: string
  username?: string | null
  /** What the call acted on (security/audit-targets.ts). */
  target?: AuditTarget
  /** How a run ended, when it was not completed (or not every file of it). */
  outcome?: 'partial' | 'failed' | 'cancelled'
}

const RUN_AUDIT_RETRY_WAITS_MS = [500, 2000]
const IMPORT_AUDIT_MISSING_MESSAGE =
  'The case was imported, but its audit entry could not be written. Tell your administrator.'

function apiCallRow(action: 'api_read' | 'api_write', call: ApiCallAudit): AuditAppendParams {
  return {
    action_type: action,
    entity_type: 'api_call',
    entity_key: call.key,
    old_value: null,
    new_value: {
      success: call.outcome === undefined || call.outcome === 'partial',
      method: call.key,
      ...(call.outcome !== undefined ? { outcome: call.outcome } : {}),
      ...call.target
    },
    user_name: auditActorName(call.username),
    metadata: { source: 'web-dispatcher' }
  }
}

export async function recordApiWriteAudit(deps: DispatcherDeps, call: ApiCallAudit): Promise<void> {
  await appendRow(deps, apiCallRow('api_write', call))
}

/**
 * The audit row of an operation, mostly an import, that ended after its request was answered. The
 * import worker has published the case by now, so a row that cannot be written
 * is tried again, and the returned message then tells the user. A replaced case
 * has its own row in any case: it is written in the transaction that swaps the two.
 */
export async function recordRunAudit(
  deps: DispatcherDeps,
  log: Pick<FastifyBaseLogger, 'error'>,
  call: ApiCallAudit,
  missingMessage = IMPORT_AUDIT_MISSING_MESSAGE
): Promise<string | undefined> {
  for (const waitMs of [...RUN_AUDIT_RETRY_WAITS_MS, undefined]) {
    try {
      await recordApiWriteAudit(deps, call)
      return undefined
    } catch (err) {
      log.error({ err, ...call.target }, `${call.key}: audit row could not be written`)
    }
    if (waitMs !== undefined) await setTimeout(waitMs)
  }
  return missingMessage
}

/**
 * Read audits are the per-request hot path, so they go through the batched
 * AuditBuffer when one is configured (flushed on interval/size/shutdown).
 * Write and auth audits above stay synchronous: a mutation must not report
 * success without its audit row.
 */
export async function recordApiReadAudit(deps: DispatcherDeps, call: ApiCallAudit): Promise<void> {
  const row = apiCallRow('api_read', call)
  if (deps.auditBuffer !== undefined) {
    await deps.auditBuffer.enqueue({ ...row, occurred_at: Date.now() })
    return
  }
  await appendRow(deps, row)
}
