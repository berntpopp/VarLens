/**
 * `case-metadata:changed` (web only): what is known about a case was changed.
 * A hint where to read again; it carries neither the new value nor who changed
 * it. New and deleted cases are announced by `cohort:summaryRebuilt`.
 */
export interface CaseChangeEvent {
  /** Null: any number of cases, or a list they share. */
  caseId: number | null
  /**
   * `metadata`: status, age, date of birth, notes; `sex` apart, as scores read
   * it; `cohorts`: the case's groups; `cohort-list`: a group itself; `any`:
   * could be each of them.
   */
  kind:
    | 'metadata'
    | 'sex'
    | 'hpo'
    | 'cohorts'
    | 'cohort-list'
    | 'comments'
    | 'metrics'
    | 'data-info'
    | 'any'
  /** Changed in another tab, browser or by another user. */
  elsewhere?: boolean
}

/** Stands in for events that were missed. */
export const ANY_CASE_CHANGED: CaseChangeEvent = { caseId: null, kind: 'any' }
