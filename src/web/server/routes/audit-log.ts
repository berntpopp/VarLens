import { z } from 'zod'
import type { StorageReadTask } from '../../../main/storage/read-executor'
import type { AuditEntityType, AuditLogEntry } from '../../../shared/types/database'
import { requireAdmin } from './guards'
import type { OverrideHandler } from './types'

const AUDIT_QUERY_MAX_LIMIT = 1000
const AUDIT_ENTITY_KEY_SCHEMA = z.string().min(1).max(512)
const AUDIT_QUERY_FILTER_SCHEMA = z
  .object({
    entity_type: z.string().max(64).optional(),
    action_type: z.string().max(64).optional(),
    user_name: z.string().max(128).optional(),
    from_timestamp: z.number().int().nonnegative().optional(),
    to_timestamp: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(AUDIT_QUERY_MAX_LIMIT).optional(),
    offset: z.number().int().nonnegative().optional()
  })
  .strict()
  .optional()

/**
 * Entity types a non-admin may read through `audit:getByEntity`: the clinical
 * change history of a variant or case variant (ACMG, stars, comments, tags).
 * Account and API-access rows (`user_account`, `api_call`) record employee
 * activity and stay administrator-only (spec P-16, role policy).
 */
const CLINICAL_AUDIT_ENTITY_LIST: readonly AuditEntityType[] = [
  'variant_annotation',
  'case_variant_annotation'
]
const CLINICAL_AUDIT_ENTITY_TYPES: ReadonlySet<AuditEntityType> = new Set<AuditEntityType>(
  CLINICAL_AUDIT_ENTITY_LIST
)

export function clinicalAuditRows(rows: readonly AuditLogEntry[]): AuditLogEntry[] {
  return rows.filter((row) => CLINICAL_AUDIT_ENTITY_TYPES.has(row.entity_type))
}

/**
 * Audit-log reads in web mode.
 *
 *   audit:getByEntity  every signed-in user (shared data, role-gated writes);
 *                      non-admins see only clinical change rows
 *   audit:query        administrator only: the full trail includes logins and
 *                      API access (employee activity)
 *
 * The dispatcher still read-audits both calls: reading the audit log is itself
 * an auditable access. Read audits are buffered, so the trail is flushed first
 * for admins (clinical annotation rows are written synchronously, never buffered).
 */
export function buildAuditLogOverrides(): Record<string, OverrideHandler> {
  const read = (type: 'audit:getByEntity' | 'audit:query', args: unknown[], deps: Deps) =>
    deps.session.getReadExecutor().execute({ type, params: args } as StorageReadTask)

  return {
    'audit:getByEntity': {
      async handle(args, request, reply, deps) {
        const parsedKey = AUDIT_ENTITY_KEY_SCHEMA.safeParse(args[0])
        if (!parsedKey.success) {
          reply.code(400)
          return { error: 'invalid-entity-key' }
        }
        const isAdmin = request.session?.user?.role === 'admin'
        if (isAdmin) {
          await deps.auditBuffer?.flush()
        }
        const readArgs = isAdmin
          ? [parsedKey.data]
          : [parsedKey.data, { entityTypes: CLINICAL_AUDIT_ENTITY_LIST }]
        const rows = (await read('audit:getByEntity', readArgs, deps)) as AuditLogEntry[]
        return isAdmin ? rows : clinicalAuditRows(rows)
      }
    },
    'audit:query': {
      async handle(args, request, reply, deps) {
        const admin = requireAdmin(request, reply)
        if (admin === undefined) return { error: 'admin-required' }
        const parsedFilter = AUDIT_QUERY_FILTER_SCHEMA.safeParse(args[0])
        if (!parsedFilter.success) {
          reply.code(400)
          return { error: 'invalid-audit-filter' }
        }
        await deps.auditBuffer?.flush()
        return await read('audit:query', [parsedFilter.data ?? {}], deps)
      }
    }
  }
}

type Deps = Parameters<OverrideHandler['handle']>[3]
