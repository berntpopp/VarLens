/**
 * Which desktop IPC channels need no sign-in, and which only read. Both lists are
 * explicit: a channel in neither counts as one that writes. Used by the sign-in gate
 * (src/main/ipc/desktop-auth-gate.ts), and to keep writes in the database that the
 * page shows (src/preload/database-switch-gate.ts, src/main/ipc/database-call-scope.ts).
 */
export const PRE_AUTH_CHANNELS = new Set([
  'auth:isAccountsEnabled',
  'auth:login',
  'auth:logout',
  'auth:currentUser',
  // Desktop platform sign-in (#295): its state, the sign-in and the lock carry no data.
  'auth:desktopStatus',
  'auth:desktopSignIn',
  'auth:desktopCancelSignIn',
  'auth:desktopLock',
  'database:cancelSwitch',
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

/** Explicit read-only + self-service channels permitted for `viewer` and above. */
export const VIEWER_CHANNELS = new Set([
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

export function isPreAuthChannel(channel: string): boolean {
  return (
    PRE_AUTH_CHANNELS.has(channel) || PRE_AUTH_PREFIXES.some((prefix) => channel.startsWith(prefix))
  )
}

/** Neither read nor write the open database: files, dialogs, caches, reference data, cancels. */
const NO_DATABASE_CHANNELS = new Set([
  'batch-import:cancel',
  'batch-import:cleanupZipTemp',
  'batch-import:extractZip',
  'batch-import:selectFiles',
  'batch-import:selectFolder',
  'batch-import:selectZip',
  'batch-import:testZipPassword',
  'cohort:geneBurdenCancel',
  'database:deleteFile',
  'database:postgresProfileRemove',
  'database:postgresProfileSave',
  'database:postgresProfileTest',
  'database:removeRecent',
  'database:showInFolder',
  'export:cancel',
  'export:revealInFolder',
  'gene-ref:update',
  'hpo-data:update',
  'import:cancel',
  'import:enrollDroppedFiles',
  'import:registerDroppedFileEnrollmentToken',
  'import:selectBedFile',
  'import:selectFile',
  'import:selectFiles',
  'jobs:cancel',
  'reference-services:setPolicy',
  'shell:openExternal',
  'vep:cancel'
])

export function needsNoDatabase(channel: string): boolean {
  return isPreAuthChannel(channel) || NO_DATABASE_CHANNELS.has(channel)
}

/** Stops something that may hang, so it must not wait for anything itself. */
export function isCancelChannel(channel: string): boolean {
  return needsNoDatabase(channel) && /cancel/i.test(channel)
}

/** Whether a call must name the session it is meant for. Unknown channels must. */
export function mayWriteToDatabase(channel: string): boolean {
  if (channel === 'auth:changePassword') return true
  return !needsNoDatabase(channel) && !VIEWER_CHANNELS.has(channel)
}

/**
 * Added by the preload behind the arguments of such a call, and taken off again by
 * main before any handler sees them.
 */
export interface SessionTag {
  varlensDatabaseSession: string
}

/** The arguments of the page, and the session it meant; null when it named none. */
export function splitSessionTag(sent: unknown[]): { args: unknown[]; sessionId: string | null } {
  const last = sent[sent.length - 1]
  if (typeof last !== 'object' || last === null || !('varlensDatabaseSession' in last)) {
    return { args: sent, sessionId: null }
  }
  const { varlensDatabaseSession: id } = last
  return { args: sent.slice(0, -1), sessionId: typeof id === 'string' ? id : null }
}
