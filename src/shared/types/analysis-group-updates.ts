import type { AffectedStatusValue, AnalysisGroupRole } from './database'

/** `members` replaces all members in the same transaction. */
export interface AnalysisGroupUpdates {
  name?: string
  description?: string | null
  members?: Array<{
    caseId: number
    role: AnalysisGroupRole
    affectedStatus: AffectedStatusValue
    individualId?: string | null
  }>
}
