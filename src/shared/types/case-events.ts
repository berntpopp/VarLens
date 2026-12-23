/**
 * `case-metadata:changed` (web only): what is known about a case was changed.
 * A hint where to read again; it carries neither the new value nor who changed
 * it. An import and a deletion end with `cohort:summaryRebuilt` as well, but one
 * of many files or cases announces each case (`stored`) while it goes on.
 */
export interface CaseChangeEvent {
  /** Null: any number of cases, or a list they share. */
  caseId: number | null
  /**
   * `metadata`: status, age, date of birth, notes; `sex` apart, as scores read
   * it; `cohorts`: the case's groups; `cohort-list`: a group itself; `stored`:
   * the case is new, replaced or gone; `any`: could be each of them.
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
    | 'stored'
    | 'any'
  /** Changed in another tab, browser or by another user. */
  elsewhere?: boolean
}

/** Stands in for events that were missed. */
export const ANY_CASE_CHANGED: CaseChangeEvent = { caseId: null, kind: 'any' }
