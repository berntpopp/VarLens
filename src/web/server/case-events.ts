/**
 * Every method that changes what is known about a case, and where the change
 * is (`CaseChangeEvent`): never a value, a text, a term or a name.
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
  'cases:resolveBuildReviews': () => ANY_CASE_CHANGED
}
