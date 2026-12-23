import type {
  CohortSearchParams,
  CohortPaginatedResult,
  CohortVariantIdentity,
  CohortSummary,
  CohortCarrier,
  GeneBurden
} from '../../types/cohort'
import type { ColumnFilterMeta } from '../../types/column-filters'
import type { IpcResult } from '../../types/errors'

export interface CohortDomainContract {
  getVariants: (params: CohortSearchParams) => Promise<IpcResult<CohortPaginatedResult>>
  getColumnMeta: () => Promise<IpcResult<ColumnFilterMeta[]>>
  getSummary: () => Promise<IpcResult<CohortSummary>>
  getCarriers: (variant: CohortVariantIdentity) => Promise<IpcResult<CohortCarrier[]>>
  getGeneBurden: () => Promise<IpcResult<GeneBurden[]>>
  getSummaryStatus: () => Promise<IpcResult<{ is_stale: boolean; last_rebuilt_at: number }>>
  rebuildSummary: () => Promise<IpcResult<void>>
  runAssociation: (config: unknown) => Promise<IpcResult<unknown>>
  cancelAssociation: () => Promise<IpcResult<void>>
}
