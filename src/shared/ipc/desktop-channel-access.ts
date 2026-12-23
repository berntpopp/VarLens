/**
 * Which desktop IPC channels need no sign-in, and which only read. Both lists are
 * explicit: a channel in neither counts as one that writes. Used by the sign-in gate
 * (src/main/ipc/desktop-auth-gate.ts) and by the gate that holds writes back while
 * the database is switched (src/preload/database-switch-gate.ts).
 */
export const PRE_AUTH_CHANNELS = new Set([
  'auth:isAccountsEnabled',
  'auth:login',
  'auth:logout',
  'auth:currentUser',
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
