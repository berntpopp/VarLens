/**
 * Desktop IPC authentication & RBAC gate (F-14, F-15).
 *
 * Active ONLY when the open local SQLite database has `accounts_enabled = 1`.
 * In default single-user desktop mode (`accounts_enabled = 0`) or when a
 * remote PostgreSQL session is active, this is a zero-overhead pass-through.
 *
 * Fail-closed policy:
 * - Pre-auth allowlist is explicit (never a blanket `database:` prefix).
 * - Read-only (`viewer`) and curation (`analyst`) channels are explicitly allowlisted;
 *   any unrecognized or admin channel defaults to `admin`.
 * - `cases:startDelete` with `{ mode: 'all' }` requires `admin` (matching `cases:deleteAll`).
 * - Active status (`is_active === 1`) and fresh role are checked on every gated call,
 *   including `auth:changePassword`.
 * - Handlers run inside `runWithRequestContext` so `auditActorName(...)` attributes
 *   writes (including across `write-worker.ts`) to the authenticated user.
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
import {
  isCancelChannel,
  isPreAuthChannel,
  needsNoDatabase,
  PRE_AUTH_CHANNELS,
  VIEWER_CHANNELS
} from '../../shared/ipc/desktop-channel-access'
import { ErrorCode, type SerializableError } from '../../shared/types/errors'
import type { DatabaseManager } from '../services/DatabaseManager'
import type { DatabaseService } from '../database/DatabaseService'
import type { SessionReadResult } from '../database/session-reads'
import { readDb } from '../database/read-db'
import { runWithRequestContext } from '../security/request-context'
import { toSerializableError } from './serializable-error'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

const MUST_CHANGE_PASSWORD_ALLOWED = new Set([...PRE_AUTH_CHANNELS, 'auth:changePassword'])

/** Explicit clinical curation / import / export channels permitted for `analyst` and above. */
const ANALYST_CHANNELS = new Set([
  'analysisGroups:addMember',
  'analysisGroups:create',
  'analysisGroups:delete',
  'analysisGroups:removeMember',
  'analysisGroups:update',
  'annotations:batchUpsertPerCase',
  'annotations:deleteGlobal',
  'annotations:deletePerCase',
  'annotations:upsertGlobal',
  'annotations:upsertPerCase',
  'batch-import:cancel',
  'batch-import:checkDuplicates',
  'batch-import:cleanupZipTemp',
  'batch-import:extractZip',
  'batch-import:selectFiles',
  'batch-import:selectFolder',
  'batch-import:selectZip',
  'batch-import:start',
  'batch-import:testZipPassword',
  'case-comments:create',
  'case-comments:delete',
  'case-comments:update',
  'case-metadata:assignCohort',
  'case-metadata:assignHpoTerm',
  'case-metadata:createCohort',
  'case-metadata:deleteCohort',
  'case-metadata:deleteExternalId',
  'case-metadata:removeCohort',
  'case-metadata:removeHpoTerm',
  'case-metadata:setCohorts',
  'case-metadata:updateCohort',
  'case-metadata:upsert',
  'case-metadata:upsertDataInfo',
  'case-metadata:upsertExternalId',
  'case-metrics:createDefinition',
  'case-metrics:delete',
  'case-metrics:upsert',
  'cases:delete',
  'cases:deleteBatch',
  'cases:resolveBuildReviews',
  'cohort:geneBurdenCancel',
  'cohort:geneBurdenCompare',
  'cohort:rebuildSummary',
  'export:cancel',
  'export:cohort',
  'export:revealInFolder',
  'export:variants',
  'gene-lists:create',
  'gene-lists:delete',
  'gene-lists:setGenes',
  'import:cancel',
  'import:enrollDroppedFiles',
  'import:jsonPreview',
  'import:registerDroppedFileEnrollmentToken',
  'import:selectBedFile',
  'import:selectFile',
  'import:selectFiles',
  'import:start',
  'import:startMultiFile',
  'import:vcfMultiPreview',
  'import:vcfPreview',
  'jobs:cancel',
  'panels:activate',
  'panels:create',
  'panels:deactivate',
  'panels:delete',
  'panels:duplicate',
  'panels:export-bed',
  'panels:generate-stringdb',
  'panels:import-panelapp',
  'panels:setGenes',
  'panels:update',
  'presets:create',
  'presets:delete',
  'presets:reorder',
  'presets:update',
  'region-files:create',
  'region-files:delete',
  'region-files:importBed',
  'tags:assignVariantTag',
  'tags:create',
  'tags:delete',
  'tags:removeVariantTag',
  'tags:setVariantTags',
  'tags:update',
  'transcripts:insertAndSwitch',
  'transcripts:switch'
])

/**
 * Determine the minimum required role for a desktop IPC channel.
 * Fails closed to `admin` for any channel not explicitly allowlisted as
 * pre-auth, `viewer`, or `analyst`.
 */
export function requiredDesktopRole(
  channel: string,
  args: readonly unknown[] = []
): UserRole | null {
  if (isPreAuthChannel(channel)) return null
  if (channel === 'cases:startDelete') {
    const first = args[0] as { mode?: unknown } | undefined
    return first?.mode === 'all' ? ROLE_ADMIN : ROLE_ANALYST
  }
  if (VIEWER_CHANNELS.has(channel)) return ROLE_VIEWER
  if (ANALYST_CHANNELS.has(channel)) return ROLE_ANALYST
  return ROLE_ADMIN
}

function ipcAuthError(code: ErrorCode, message: string, userMessage: string): SerializableError {
  return { code, message, userMessage }
}

type AccountsState = SessionReadResult<'accounts:state'>
/** For calls that need no database, when the drive with the accounts does not answer. */
const lastState = new WeakMap<DatabaseService, { username?: string; state: AccountsState }>()
/** So long such a call waits for the accounts if it was allowed before. */
const ACCOUNTS_LIMIT_MS = 1_000

async function accountsState(db: DatabaseService, channel: string): Promise<AccountsState> {
  const username = db.user?.username
  const last = lastState.get(db)
  const known = last?.username === username && needsNoDatabase(channel) ? last?.state : undefined
  if (known !== undefined && isCancelChannel(channel)) return known

  const asked = readDb(db, 'accounts:state', username ?? null).then((state) => {
    lastState.set(db, { username, state })
    return state
  })
  if (known === undefined) return asked
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooLong = new Promise<AccountsState>((done) => {
    timer = setTimeout(() => done(known), ACCOUNTS_LIMIT_MS)
  })
  return Promise.race([asked.catch(() => known), tooLong]).finally(() => clearTimeout(timer))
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

      const user = db?.user ?? null
      const minRole = requiredDesktopRole(channel, args)
      // Nothing to check, so that these work without the drive of the database.
      if (db === null || (minRole === null && user === null)) return listener(event, ...args)

      let accounts: AccountsState
      try {
        accounts = await accountsState(db, channel)
        const manager = getDbManager()
        // Closed meanwhile to be opened again with the same data, as for an encryption.
        if (manager.getCurrentSessionOrNull() === null) await manager.whenReopened()
      } catch (error) {
        return toSerializableError(error)
      }
      if (!accounts.isEnabled) return listener(event, ...args)

      let effectiveRole: UserRole | null = null

      if (minRole !== null) {
        if (user === null) {
          return ipcAuthError(
            ErrorCode.UNAUTHENTICATED,
            `Authentication required for ${channel}`,
            'Please sign in to access this database.'
          )
        }

        const stored = accounts.user
        if (stored === undefined || stored.is_active !== 1) {
          return ipcAuthError(
            ErrorCode.UNAUTHENTICATED,
            `Account inactive or missing for ${channel}`,
            'Your account is no longer active. Please sign in again.'
          )
        }

        if (!MUST_CHANGE_PASSWORD_ALLOWED.has(channel) && stored.must_change_password === 1) {
          return ipcAuthError(
            ErrorCode.FORBIDDEN,
            `Password change required before calling ${channel}`,
            'You must change your password before accessing this database.'
          )
        }

        if (!roleAtLeast(stored.role, minRole)) {
          return ipcAuthError(
            ErrorCode.FORBIDDEN,
            `Insufficient role (${stored.role}) for ${channel}; requires ${minRole}`,
            'You do not have permission to perform this action.'
          )
        }

        effectiveRole = normalizeUserRole(stored.role) ?? ROLE_VIEWER
      }

      if (user !== null) {
        const role = effectiveRole ?? normalizeUserRole(user.role) ?? ROLE_VIEWER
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
