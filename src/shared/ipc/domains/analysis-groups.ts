import type { AnalysisGroup, AnalysisGroupMember } from '../../types/api'
import type { IpcResult } from '../../types/errors'
import type { ExpectedValues } from '../../types/expected-values'
import type { AnalysisGroupUpdates } from '../../types/analysis-group-updates'

/** A member without all of its variants: being imported or deleted, or its import failed. */
export interface UnfinishedFamilyMember {
  case_name: string
  role: string
}

export interface ListedAnalysisGroup extends AnalysisGroup {
  /** Those that a segregation filter reads: until they are complete, it judges no such family. */
  unfinished_members?: UnfinishedFamilyMember[]
}

export interface AnalysisGroupsDomainContract {
  list: () => Promise<IpcResult<ListedAnalysisGroup[]>>
  get: (id: number) => Promise<IpcResult<AnalysisGroup & { members: AnalysisGroupMember[] }>>
  create: (params: {
    name: string
    groupType?: string
    description?: string
  }) => Promise<IpcResult<AnalysisGroup>>
  update: (
    id: number,
    params: AnalysisGroupUpdates,
    expected?: ExpectedValues
  ) => Promise<IpcResult<AnalysisGroup>>
  delete: (id: number, expected?: ExpectedValues) => Promise<IpcResult<void>>
  addMember: (params: {
    groupId: number
    caseId: number
    role: string
    affectedStatus?: string
    individualId?: string
  }) => Promise<IpcResult<AnalysisGroupMember>>
  removeMember: (groupId: number, caseId: number) => Promise<IpcResult<void>>
  getForCase: (caseId: number) => Promise<IpcResult<AnalysisGroup | null>>
}
