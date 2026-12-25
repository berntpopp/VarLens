import type {
  CaseMetadata,
  CaseMetadataUpdates,
  FullCaseMetadata,
  CohortGroup,
  CaseHpoTerm,
  CaseDataInfo,
  CaseDataInfoUpdates,
  CaseExternalId
} from '../../types/api'
import type { CaseChangeEvent } from '../../types/case-events'
import type { IpcResult } from '../../types/errors'
import type { ExpectedValues } from '../../types/expected-values'
import type { HpoTermFlags } from '../../types/hpo-profile'

export interface CaseMetadataDomainContract {
  get: (caseId: number) => Promise<IpcResult<CaseMetadata | null>>
  upsert: (
    caseId: number,
    updates: CaseMetadataUpdates,
    expected?: ExpectedValues
  ) => Promise<IpcResult<CaseMetadata>>
  listCohorts: () => Promise<IpcResult<CohortGroup[]>>
  createCohort: (name: string, description?: string | null) => Promise<IpcResult<CohortGroup>>
  updateCohort: (
    cohortId: number,
    updates: { name?: string; description?: string | null },
    expected?: ExpectedValues
  ) => Promise<IpcResult<CohortGroup>>
  deleteCohort: (cohortId: number, expected?: ExpectedValues) => Promise<IpcResult<void>>
  assignCohort: (caseId: number, cohortId: number) => Promise<IpcResult<void>>
  removeCohort: (caseId: number, cohortId: number) => Promise<IpcResult<void>>
  setCohorts: (
    caseId: number,
    cohortIds: number[],
    expected?: ExpectedValues
  ) => Promise<IpcResult<void>>
  assignHpoTerm: (
    caseId: number,
    hpoId: string,
    hpoLabel: string,
    /** Sets the term's status (upsert); omitted: new terms are present, existing keep theirs. */
    flags?: HpoTermFlags,
    expected?: ExpectedValues
  ) => Promise<IpcResult<CaseHpoTerm>>
  removeHpoTerm: (
    caseId: number,
    hpoId: string,
    expected?: ExpectedValues
  ) => Promise<IpcResult<void>>
  getDataInfo: (caseId: number) => Promise<IpcResult<CaseDataInfo | null>>
  upsertDataInfo: (
    caseId: number,
    updates: CaseDataInfoUpdates,
    expected?: ExpectedValues
  ) => Promise<IpcResult<CaseDataInfo>>
  listExternalIds: (caseId: number) => Promise<IpcResult<CaseExternalId[]>>
  upsertExternalId: (
    caseId: number,
    idType: string,
    idValue: string,
    expected?: ExpectedValues
  ) => Promise<IpcResult<CaseExternalId>>
  deleteExternalId: (
    caseId: number,
    idType: string,
    expected?: ExpectedValues
  ) => Promise<IpcResult<void>>
  distinctHpoTerms: () => Promise<IpcResult<Array<{ hpo_id: string; hpo_label: string }>>>
  distinctPlatforms: () => Promise<IpcResult<string[]>>
  distinctExternalIdTypes: () => Promise<IpcResult<string[]>>
  getFullMetadata: (caseId: number) => Promise<IpcResult<FullCaseMetadata>>
  /** Web: metadata, comments, metrics or data info were changed. Desktop never calls it. */
  onChanged: (callback: (event: CaseChangeEvent) => void) => () => void
}
