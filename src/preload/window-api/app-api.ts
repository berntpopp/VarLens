import type { PreloadDomainApis } from './domains'
import type { WindowAPI } from '../../shared/types/api'

type AppWindowApi = Pick<
  WindowAPI,
  | 'caseMetadata'
  | 'caseComments'
  | 'caseMetrics'
  | 'transcripts'
  | 'tags'
  | 'audit'
  | 'geneLists'
  | 'regionFiles'
  | 'panels'
  | 'geneRef'
  | 'auth'
  | 'analysisGroups'
  | 'protein'
  | 'gnomad'
  | 'presets'
>

/** Domain bindings, exposed as they are (see core-api.ts for why nothing is re-wrapped). */
export function createAppApi(domains: PreloadDomainApis): AppWindowApi {
  return {
    caseMetadata: domains.caseMetadataDomain,
    caseComments: domains.caseCommentsDomain,
    caseMetrics: domains.caseMetricsDomain,
    transcripts: domains.transcriptsDomain,
    tags: domains.tagsDomain,
    audit: domains.auditLogDomain,
    geneLists: domains.geneListsDomain,
    regionFiles: domains.regionFilesDomain,
    panels: domains.panelsDomain,
    geneRef: domains.geneRefDomain,
    auth: domains.authDomain,
    analysisGroups: domains.analysisGroupsDomain,
    protein: domains.proteinDomain,
    gnomad: domains.gnomadDomain,
    presets: domains.filterPresetsDomain
  }
}
