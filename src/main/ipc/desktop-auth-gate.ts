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
  // Desktop platform sign-in (#295): its state, the sign-in and the lock carry no data.
  'auth:desktopStatus',
  'auth:desktopSignIn',
  'auth:desktopCancelSignIn',
  'auth:desktopLock',
  'database:capabilities',
  'database:create',
  'database:info',
  'database:open',
  'database:postgresDiagnostics',
  'database:postgresProfileOpen',
  'database:postgresProfilesList',
  'database:recentList',
  'database:selectFile',
  'database:selectSaveLocation',
  'shell:updateUserDomains'
])

const PRE_AUTH_PREFIXES = ['system:', 'updater:', 'debug:', 'perf:']

const MUST_CHANGE_PASSWORD_ALLOWED = new Set([...PRE_AUTH_CHANNELS, 'auth:changePassword'])

/** Explicit read-only + self-service channels permitted for `viewer` and above. */
const VIEWER_CHANNELS = new Set([
  'auth:changePassword',
  'analysisGroups:get',
  'analysisGroups:getForCase',
  'analysisGroups:list',
  'annotations:batchGet',
  'annotations:getForVariant',
  'annotations:getGlobal',
  'annotations:getPerCase',
  'audit:getByEntity',
  'case-comments:list',
  'case-metadata:distinctExternalIdTypes',
  'case-metadata:distinctHpoTerms',
  'case-metadata:distinctPlatforms',
  'case-metadata:get',
  'case-metadata:getCaseCohorts',
  'case-metadata:getCohortByName',
  'case-metadata:getDataInfo',
  'case-metadata:getFullMetadata',
  'case-metadata:getHpoTerms',
  'case-metadata:listCohorts',
  'case-metadata:listExternalIds',
  'case-metrics:listDefinitions',
  'case-metrics:listForCase',
  'cases:availableBuilds',
  'cases:buildReviews',
  'cases:list',
  'cases:query',
  'cohort:carriers',
  'cohort:columnMeta',
  'cohort:geneBurden',
  'cohort:summary',
  'cohort:summaryStatus',
  'cohort:variants',
  'gene-lists:getGenes',
  'gene-lists:list',
  'gene-ref:assemblies',
  'gene-ref:check-updates',
  'gene-ref:info',
  'gnomad:clinvar',
  'gnomad:variants',
  'hpo-data:explainGene',
  'hpo-data:status',
  'hpo:search',
  'jobs:get',
  'jobs:list',
  'jobs:progress',
  'myvariant:fetch',
  'panels:active-for-case',
  'panels:autocomplete',
  'panels:get',
  'panels:getGenes',
  'panels:list',
  'panels:resolutionStatus',
  'panels:search-panelapp',
  'panels:validate-symbols',
  'presets:list',
  'protein:domains',
  'protein:gene-structure',
  'protein:mapping',
  'protein:structure',
  'reference-services:status',
  'region-files:list',
  'shell:openExternal',
  'spliceai:fetch',
  'tags:getUsageCount',
  'tags:getVariantTags',
  'tags:list',
  'transcripts:list',
  'variants:columnMeta',
  'variants:filterOptions',
  'variants:geneSymbols',
  'variants:query',
  'variants:search',
  'variants:shortlist',
  'variants:typeCounts',
  'variants:typesPresent',
  'vep:cancel',
  'vep:fetch',
  'vep:getCacheStats'
])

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

function isPreAuthChannel(channel: string): boolean {
  return (
    PRE_AUTH_CHANNELS.has(channel) || PRE_AUTH_PREFIXES.some((prefix) => channel.startsWith(prefix))
  )
}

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
      const minRole = requiredDesktopRole(channel, args)
      let effectiveRole: UserRole | null = null

      if (minRole !== null) {
        if (user === null) {
          return ipcAuthError(
            ErrorCode.UNAUTHENTICATED,
            `Authentication required for ${channel}`,
            'Please sign in to access this database.'
          )
        }

        const stored = db.auth.getUser(user.username)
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
