import type { MetricDefinition, CaseMetricWithDefinition, CaseMetric } from '../../types/database'
import type { MetricValue } from '../../types/api'
import type { IpcResult } from '../../types/errors'
import type { ExpectedValues } from '../../types/expected-values'

export interface CaseMetricsDomainContract {
  listDefinitions: () => Promise<IpcResult<MetricDefinition[]>>
  createDefinition: (
    name: string,
    valueType: 'numeric' | 'text' | 'date',
    unit: string,
    category: string
  ) => Promise<IpcResult<MetricDefinition>>
  listForCase: (caseId: number) => Promise<IpcResult<CaseMetricWithDefinition[]>>
  upsert: (
    caseId: number,
    metricId: number,
    value: MetricValue,
    expected?: ExpectedValues
  ) => Promise<IpcResult<CaseMetric>>
  delete: (caseId: number, metricId: number, expected?: ExpectedValues) => Promise<IpcResult<void>>
}
