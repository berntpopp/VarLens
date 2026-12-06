/**
 * Desktop IPC authentication & RBAC gate (F-14, F-15).
 *
 * Active ONLY when the open local SQLite database has `accounts_enabled = 1`.
 * In default single-user desktop mode (`accounts_enabled = 0`) or when a
 * remote PostgreSQL session is active, this is a zero-overhead pass-through.
 *
 * When enabled:
 * - Blocks unauthenticated access to clinical/data/mutation channels
 * - Blocks data access while `must_change_password = 1` (except password change / logout)
 * - Enforces viewer / analyst / admin RBAC on desktop IPC channels
 * - Runs the handler inside `runWithRequestContext` so `auditActorName(...)`
 *   attributes audit rows to the authenticated user (never renderer-supplied `user_name`)
 */
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import {
  ROLE_ADMIN,
  ROLE_ANALYST,
  ROLE_VIEWER,
  normalizeUserRole,
  roleAtLeast,
  type UserRole
} from '../../shared/auth/auth-constants'
import { ErrorCode, type SerializableError } from '../../shared/types/errors'
import type { DatabaseManager } from '../services/DatabaseManager'
import type { DatabaseService } from '../database/DatabaseService'
import { runWithRequestContext } from '../security/request-context'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

const PRE_AUTH_CHANNELS = new Set([
  'auth:isAccountsEnabled',
  'auth:login',
  'auth:logout',
  'auth:currentUser',
  'shell:updateUserDomains'
])

const PRE_AUTH_PREFIXES = ['system:', 'database:', 'updater:', 'debug:']

const MUST_CHANGE_PASSWORD_ALLOWED = new Set([
  ...PRE_AUTH_CHANNELS,
  'auth:changePassword'
])

const ADMIN_CHANNELS = new Set([
  'auth:listUsers',
  'auth:createUser',
  'auth:setRole',
  'auth:deactivateUser',
  'auth:reactivateUser',
  'auth:resetPassword',
  'audit:query',
  'cases:deleteAll'
])

const ANALYST_PREFIXES = [
  'annotations:upsert',
  'annotations:batchUpsert',
  'annotations:delete',
  'cases:delete',
  'cases:startDelete',
  'cases:resolveBuildReviews',
  'case-metadata:upsert',
  'case-metadata:create',
  'case-metadata:update',
  'case-metadata:delete',
  'case-metadata:assign',
  'case-metadata:remove',
  'case-metadata:set',
  'case-comments:create',
  'case-comments:update',
  'case-comments:delete',
  'case-metrics:create',
  'case-metrics:upsert',
  'case-metrics:delete',
  'tags:create',
  'tags:update',
  'tags:delete',
  'tags:assign',
  'tags:remove',
  'tags:set',
  'filter-presets:create',
  'filter-presets:update',
  'filter-presets:delete',
  'filter-presets:reorder',
  'gene-lists:create',
  'gene-lists:delete',
  'gene-lists:set',
  'panels:create',
  'panels:update',
  'panels:delete',
  'panels:duplicate',
  'panels:set',
  'panels:activate',
  'panels:deactivate',
  'panels:import',
  'region-files:create',
  'region-files:delete',
  'analysis-groups:create',
  'analysis-groups:update',
  'analysis-groups:delete',
  'analysis-groups:add',
  'analysis-groups:remove',
  'import:start',
  'import:cancel',
  'batch-import:start',
  'batch-import:cancel',
  'export:variants',
  'export:cohort',
  'export:cancel'
]

function isPreAuthChannel(channel: string): boolean {
  return (
    PRE_AUTH_CHANNELS.has(channel) ||
    PRE_AUTH_PREFIXES.some((prefix) => channel.startsWith(prefix))
  )
}

export function requiredDesktopRole(channel: string): UserRole | null {
  if (isPreAuthChannel(channel)) return null
  if (ADMIN_CHANNELS.has(channel)) return ROLE_ADMIN
  if (ANALYST_PREFIXES.some((prefix) => channel.startsWith(prefix))) return ROLE_ANALYST
  return ROLE_VIEWER
}

function ipcAuthError(code: ErrorCode, message: string, userMessage: string): SerializableError {
  return { code, message, userMessage }
}

/**
 * Wrap `ipcMain` so every `handle(...)` enforces desktop SQLite accounts auth
 * and role checks when `accounts_enabled` is active on the current database.
 */
export function gateIpcMainOnDesktopAuth(
  ipcMain: IpcMain,
  getDbManager: () => DatabaseManager,
  getDb: () => DatabaseService
): IpcMain {
  const handle = (channel: string, listener: InvokeHandler): void => {
    ipcMain.handle(channel, async (event, ...args) => {
      let db: DatabaseService | null = null
      try {
        const session = getDbManager().getCurrentSessionOrNull()
        if (session !== null && session.capabilities.backend === 'sqlite') {
          db = getDb()
        }
      } catch {
        // No database open yet (or DatabaseManager uninitialized) — pass through.
      }

      if (db === null || !db.isAccountsEnabled()) {
        return listener(event, ...args)
      }

      const user = db.user
      const minRole = requiredDesktopRole(channel)

      if (minRole !== null) {
        if (user === null) {
          return ipcAuthError(
            ErrorCode.UNAUTHENTICATED,
            `Authentication required for ${channel}`,
            'Please sign in to access this database.'
          )
        }

        if (!MUST_CHANGE_PASSWORD_ALLOWED.has(channel)) {
          const stored = db.auth.getUser(user.username)
          if (stored === undefined || stored.is_active !== 1) {
            return ipcAuthError(
              ErrorCode.UNAUTHENTICATED,
              `Account inactive or missing for ${channel}`,
              'Your account is no longer active. Please sign in again.'
            )
          }
          if (stored.must_change_password === 1) {
            return ipcAuthError(
              ErrorCode.FORBIDDEN,
              `Password change required before calling ${channel}`,
              'You must change your password before accessing this database.'
            )
          }
        }

        if (!roleAtLeast(user.role, minRole)) {
          return ipcAuthError(
            ErrorCode.FORBIDDEN,
            `Insufficient role (${user.role}) for ${channel}; requires ${minRole}`,
            'You do not have permission to perform this action.'
          )
        }
      }

      if (user !== null) {
        const role = normalizeUserRole(user.role) ?? ROLE_VIEWER
        return runWithRequestContext(
          {
            actor: { id: user.id, username: user.username, role },
            runtime: 'desktop',
            operation: channel
          },
          () => listener(event, ...args)
        )
      }

      return listener(event, ...args)
    })
  }

  return new Proxy(ipcMain, {
    get(target, property, receiver) {
      if (property === 'handle') return handle
      const value: unknown = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}
