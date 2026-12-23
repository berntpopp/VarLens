/**
 * Every method that changes what is known about a case, or a definition that
 * cases share, and where the change is (`CaseChangeEvent`): never a value, a text, a term or a name.
 */
import { ANY_CASE_CHANGED, type CaseChangeEvent } from '../../shared/types/case-events'
import type { WebEventHub } from './events'
import { WEB_EVENT_CASE_CHANGED } from './web-event-types'

type Where = (args: never, result: unknown) => CaseChangeEvent

const inCase =
  (kind: CaseChangeEvent['kind']): Where =>
  ([caseId]: [number]) => ({ caseId, kind })
const cohortList: Where = () => ({ caseId: null, kind: 'cohort-list' })
/** These name the comment; its case is in the answer. */
const inCaseOfComment: Where = (_args, result) => ({
  caseId: (result as { case_id?: number } | null)?.case_id ?? null,
  kind: 'comments'
})

/** A panel, a family, ...: named by the first argument, or new. */
const definition =
  (kind: CaseChangeEvent['kind']): Where =>
  ([id]: [number]) => ({ caseId: null, kind, id })
const newDefinition =
  (kind: CaseChangeEvent['kind']): Where =>
  (_args, result) => ({ caseId: null, kind, id: (result as { id?: number } | null)?.id })
const activePanel: Where = ([caseId, id]: [number, number]) => ({
  caseId,
  kind: 'active-panels',
  id
})

/** Tells every user that a case is new, replaced or gone. */
export function announceStoredCase(events: Pick<WebEventHub, 'publishHint'>, caseId: number): void {
  const change: CaseChangeEvent = { caseId, kind: 'stored' }
  events.publishHint(WEB_EVENT_CASE_CHANGED, change, ANY_CASE_CHANGED)
}

export const CASE_CHANGES: Record<string, Where | undefined> = {
  'case-metadata:upsert': ([caseId, updates]: [number, { sex?: unknown }]) => ({
    caseId,
    kind: updates.sex === undefined ? 'metadata' : 'sex'
  }),
  'case-metadata:assignHpoTerm': inCase('hpo'),
  'case-metadata:removeHpoTerm': inCase('hpo'),
  'case-metadata:assignCohort': inCase('cohorts'),
  'case-metadata:removeCohort': inCase('cohorts'),
  'case-metadata:setCohorts': inCase('cohorts'),
  'case-metadata:createCohort': cohortList,
  'case-metadata:updateCohort': cohortList,
  'case-metadata:deleteCohort': cohortList,
  'case-metadata:upsertDataInfo': inCase('data-info'),
  'case-metadata:upsertExternalId': inCase('data-info'),
  'case-metadata:deleteExternalId': inCase('data-info'),
  'case-comments:create': inCase('comments'),
  'case-comments:update': inCaseOfComment,
  'case-comments:delete': inCaseOfComment,
  'case-metrics:upsert': inCase('metrics'),
  'case-metrics:delete': inCase('metrics'),
  'case-metrics:createDefinition': () => ({ caseId: null, kind: 'metrics' }),
  'cases:resolveBuildReviews': () => ANY_CASE_CHANGED,

  'panels:create': newDefinition('panels'),
  'panels:duplicate': newDefinition('panels'),
  'panels:importPanelApp': newDefinition('panels'),
  'panels:generateStringDb': newDefinition('panels'),
  'panels:update': ([{ id }]: [{ id: number }]) => ({ caseId: null, kind: 'panels', id }),
  'panels:setGenes': definition('panels'),
  'panels:delete': definition('panels'),
  'panels:activate': activePanel,
  'panels:deactivate': activePanel,
  'gene-lists:create': newDefinition('gene-lists'),
  'gene-lists:setGenes': definition('gene-lists'),
  'gene-lists:delete': definition('gene-lists'),
  'region-files:create': newDefinition('region-files'),
  'region-files:importBed': definition('region-files'),
  'region-files:delete': definition('region-files'),
  'analysis-groups:create': newDefinition('families'),
  'analysis-groups:update': definition('families'),
  'analysis-groups:delete': definition('families'),
  'analysis-groups:addMember': ([{ groupId }]: [{ groupId: number }]) => ({
    caseId: null,
    kind: 'families',
    id: groupId
  }),
  'analysis-groups:removeMember': definition('families'),
  'presets:create': newDefinition('presets'),
  'presets:update': definition('presets'),
  'presets:delete': definition('presets'),
  'presets:reorder': () => ({ caseId: null, kind: 'presets' })
}
