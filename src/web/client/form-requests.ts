/**
 * The requests that a locked form waits for: it takes no input until its save has
 * ended, so one that is never answered must end as well.
 */
export const FORM_WRITE_TIMEOUT_MS = 10_000
export const FORM_READ_TIMEOUT_MS = 15_000

const READS: Record<string, readonly string[]> = {
  analysisGroups: ['get', 'list'],
  caseComments: ['list'],
  caseMetadata: [
    'distinctExternalIdTypes',
    'distinctPlatforms',
    'getDataInfo',
    'listCohorts',
    'listExternalIds'
  ],
  caseMetrics: ['listDefinitions', 'listForCase'],
  geneLists: ['getGenes', 'list'],
  panels: ['get', 'getGenes', 'list', 'validateSymbols'],
  presets: ['list'],
  regionFiles: ['list'],
  tags: ['getVariantTags', 'list']
}
const WRITES: Record<string, readonly string[]> = {
  analysisGroups: ['addMember', 'create', 'delete', 'removeMember', 'update'],
  caseComments: ['create', 'update'],
  caseMetadata: ['updateCohort', 'upsertExternalId'],
  caseMetrics: ['createDefinition', 'upsert'],
  geneLists: ['create', 'setGenes'],
  panels: ['create', 'delete', 'setGenes', 'update'],
  presets: ['create', 'update'],
  tags: ['create', 'update']
}

export interface RequestLimit {
  ms: number
  /** For the user. */
  message: string
  isWrite: boolean
}

export function formRequestLimit(domain: string, method: string): RequestLimit | null {
  if (WRITES[domain]?.includes(method) === true) {
    return {
      ms: FORM_WRITE_TIMEOUT_MS,
      message:
        'The server did not answer in time. The change may not be saved; check what is stored before you save it again.',
      isWrite: true
    }
  }
  if (READS[domain]?.includes(method) === true) {
    return {
      ms: FORM_READ_TIMEOUT_MS,
      message: 'The server did not answer in time. Please try again.',
      isWrite: false
    }
  }
  return null
}
