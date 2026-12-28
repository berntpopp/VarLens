/**
 * Small reads of the open database that the main process needs itself, by name.
 *
 * SQLite reads files synchronously, and a file on a network drive that stopped answering
 * would freeze the app. So the main process asks with `readDb` (read-db.ts): in the app the read runs
 * on the thread that DbPool keeps free for them. Unit tests have no worker bundles;
 * there it runs in place.
 */
import { panelStatusGenomeBuild } from '../../shared/filters/panel-intervals'
import type { CohortSearchParams } from '../../shared/types/cohort'
import type { AuditQueryParams } from '../storage/audit-log-types'
import type { PanelResolutionRequest } from '../../shared/types/panels'
import { checkDuplicates } from '../import/batch-utils'
import { hasInterruptedImports } from '../workers/import-recovery'
import { apiCacheOf } from '../services/api/ApiCache'
import { compoundHetGap } from './compound-het-index'
import type { DatabaseService } from './DatabaseService'
import type { GeneReferenceDb } from './GeneReferenceDb'
import { resolvePanelIntervalsInPlace, type PanelAwareFilter } from './panel-interval-resolution'
import { needsStartupRebuild } from './startup-rebuild-check'
import type { VariantFilter } from './types'

/** What the reads use of it: a DatabaseService, or in a worker its repositories. */
export type SessionReader = Pick<
  DatabaseService,
  | 'analysisGroups'
  | 'auditLog'
  | 'auth'
  | 'cases'
  | 'cohortSummary'
  | 'database'
  | 'filterPresets'
  | 'metadata'
  | 'panels'
  | 'variants'
>

export interface ReadSource {
  db: SessionReader
  geneReference: () => GeneReferenceDb | null
}

/** Copies the filter; its active panel becomes regions, exactly as for the table on screen. */
function resolvePanels<T extends object>(source: ReadSource, filter: T, caseId?: number): T {
  const resolved = { ...filter } as T & PanelAwareFilter
  if ((resolved.active_panel_ids?.length ?? 0) > 0) {
    resolvePanelIntervalsInPlace(resolved, source.db, source.geneReference(), caseId)
  }
  return resolved
}

const READS = {
  /** Asked before every call: whether one must sign in, and that user as stored now. */
  'accounts:state': ({ db }: ReadSource, username: string | null) => {
    const isEnabled = db.auth.isAccountsEnabled()
    const user = isEnabled && username !== null ? db.auth.getUser(username) : undefined
    return { isEnabled, user }
  },
  'accounts:user': ({ db }: ReadSource, username: string) => db.auth.getUser(username),
  'accounts:list': ({ db }: ReadSource) => db.auth.listUsers(),

  'analysis-groups:list': ({ db }: ReadSource) => db.analysisGroups.listGroups(),
  'analysis-groups:get': ({ db }: ReadSource, groupId: number) =>
    db.analysisGroups.getGroupWithMembers(groupId),
  'analysis-groups:getForCase': ({ db }: ReadSource, caseId: number) =>
    db.analysisGroups.getGroupForCase(caseId),

  'api-cache:get': ({ db }: ReadSource, key: string) => apiCacheOf(db.database).get(key),
  'api-cache:stats': ({ db }: ReadSource) => apiCacheOf(db.database).getCacheStats(),

  'audit:getByEntity': ({ db }: ReadSource, entityKey: string) =>
    db.auditLog.getByEntityKey(entityKey),
  'audit:query': ({ db }: ReadSource, params: AuditQueryParams) => db.auditLog.query(params),

  'case-comments:list': ({ db }: ReadSource, caseId: number) =>
    db.metadata.listCaseComments(caseId),
  'case-metrics:listDefinitions': ({ db }: ReadSource) => db.metadata.listMetricDefinitions(),
  'case-metrics:listForCase': ({ db }: ReadSource, caseId: number) =>
    db.metadata.listCaseMetrics(caseId),

  'cases:buildReviews': ({ db }: ReadSource) => db.cases.listBuildReviews(),
  'cases:duplicates': ({ db }: ReadSource, filePaths: string[], stripText?: string) =>
    checkDuplicates(db, filePaths, stripText),
  'cases:existingNames': ({ db }: ReadSource, names: string[]) =>
    db.cases.getExistingCaseNames(names),
  'cases:genomeBuild': ({ db }: ReadSource, caseId: number) =>
    db.cases.getCase(caseId).genome_build,

  'cohort:compoundHetGap': ({ db }: ReadSource) => compoundHetGap(db.database),
  'cohort:isStale': ({ db }: ReadSource) => db.cohortSummary.getStatus().is_stale,
  /** The active panel of a cohort query as regions. */
  'cohort:resolvePanels': (source: ReadSource, params: CohortSearchParams) =>
    resolvePanels(source, params),

  'panels:resolutionStatus': (
    { db, geneReference }: ReadSource,
    request: PanelResolutionRequest
  ) => {
    // A raw read, not `cases.getCase`: an unknown case falls back to the
    // default build exactly as on PostgreSQL instead of throwing.
    const caseRow =
      request.genomeBuild === undefined && request.caseId !== undefined
        ? (db.database
            .prepare('SELECT genome_build FROM cases WHERE id = ?')
            .get(request.caseId) as { genome_build: string | null } | undefined)
        : undefined
    const reference = geneReference()
    if (reference === null) throw new Error('The gene reference data is not available')
    return db.panels.getResolutionStatus(
      request.panelIds,
      panelStatusGenomeBuild(request.genomeBuild, caseRow?.genome_build),
      reference
    )
  },
  'phenotype:profiles': ({ db }: ReadSource, caseId: number | null) =>
    db.metadata.getPhenotypeProfiles(caseId),
  /** Desktop platform sign-in (#295): local-accounts flag and bound identity. */
  'platform:binding': ({ db }: ReadSource) => ({
    isAccountsEnabled: db.auth.isAccountsEnabled(),
    platformIdentity: db.auth.platformIdentity()
  }),
  'presets:list': ({ db }: ReadSource) => db.filterPresets.listPresets(),

  /** What an opened database needs first. */
  'startup:state': ({ db }: ReadSource) => ({
    isInterrupted: hasInterruptedImports(db.database),
    needsRebuild: needsStartupRebuild(db.database)
  }),

  /** The statement of a variant export, for the variants that the table shows. */
  'variants:compileExport': (source: ReadSource, filter: VariantFilter, limit: number) => {
    const resolved = resolvePanels(source, filter, filter.case_id)
    return source.db.variants.compileExportQuery(resolved, limit)
  }
}

export type SessionRead = keyof typeof READS
export type SessionReadArgs<T extends SessionRead> =
  Parameters<(typeof READS)[T]> extends [ReadSource, ...infer P] ? P : []
export type SessionReadResult<T extends SessionRead> = ReturnType<(typeof READS)[T]>

/** In the thread that has the connection. */
export function runSessionRead<T extends SessionRead>(
  source: ReadSource,
  name: T,
  args: SessionReadArgs<T>
): SessionReadResult<T> {
  const read = READS[name] as unknown as (
    source: ReadSource,
    ...args: unknown[]
  ) => SessionReadResult<T>
  return read(source, ...args)
}
