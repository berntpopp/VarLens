/**
 * The case list follows what others change about its cases: status, sex, and
 * the groups and HPO terms it can be filtered by (`useCaseEvents`).
 */
import type { CaseChangeEvent } from '../../../shared/types/case-events'
import { isOneOf, useCaseChanges } from './useCaseEvents'
import { caseDeletionsRunning } from './useStoredCasesChanged'

/** Case ids; `all`: a group itself changed, or changes were missed. */
export type ChangedRows = ReadonlySet<number> | 'all'

export function useChangedCaseRows(list: {
  /** Such a case is in the loaded part of the list, or could get into it. */
  isListed: (caseId: number) => boolean
  refresh: () => Promise<void>
}): { takeChangedRows: () => ChangedRows; noteChangedRows: (rows: ChangedRows) => void } {
  /** Not read again yet. */
  let pending: ChangedRows = new Set()

  function noteChangedRows(rows: ChangedRows): void {
    pending = rows === 'all' || pending === 'all' ? 'all' : new Set([...pending, ...rows])
  }

  const rowsOf = (change: CaseChangeEvent): ChangedRows => {
    if (!isOneOf(change, 'metadata', 'sex', 'hpo', 'cohorts', 'cohort-list')) return new Set()
    if (change.caseId === null) return 'all'
    return new Set(list.isListed(change.caseId) ? [change.caseId] : [])
  }

  useCaseChanges((changes) => {
    for (const change of changes) noteChangedRows(rowsOf(change))
    // While this tab deletes cases, the list is ahead of the database; it is refreshed after that.
    if (caseDeletionsRunning.value > 0) return
    if (pending === 'all' || pending.size > 0) void list.refresh()
  })

  return {
    noteChangedRows,
    takeChangedRows: () => {
      const rows = pending
      pending = new Set()
      return rows
    }
  }
}
