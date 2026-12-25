/**
 * The metric values of one case and the metric catalog, with their writes.
 *
 * Reads come from the query cache (`queries/case-metrics.ts`) and follow the
 * case passed in; a case id of 0 reads nothing. A write resolves once what it
 * changed has been refetched.
 */

import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useQuery } from '@pinia/colada'
import type {
  MetricDefinition,
  CaseMetricWithDefinition,
  MetricValue
} from '../../../shared/types/api'
import { unwrapIpcResult } from '../../../shared/types/errors'
import type { ExpectedValues } from '../../../shared/types/expected-values'
import { unwrapDeleted, unwrapSaved } from './refused-saves'
import { caseMetricsQuery, metricDefinitionsQuery } from '../queries/case-metrics'
import { queryApi } from '../queries/gate'
import { refetchAfterWrite } from '../queries/invalidation'
import { queryKeys } from '../queries/keys'

/** The value that a write may replace; none is stored also after somebody deleted it. */
const expectedMetric = (seen: MetricValue | null, orNone: boolean): ExpectedValues =>
  Object.fromEntries(
    (['numeric_value', 'text_value', 'date_value'] as const).map((field) => [
      field,
      [...new Set([seen?.[field] ?? null, ...(orNone ? [null] : [])])]
    ])
  )

export function useCaseMetrics(caseId: MaybeRefOrGetter<number>) {
  const { data: definitionData } = useQuery(metricDefinitionsQuery)
  const { data, isPending } = useQuery(() => caseMetricsQuery(toValue(caseId)))
  const definitions = computed<MetricDefinition[]>(() => definitionData.value ?? [])
  const metrics = computed<CaseMetricWithDefinition[]>(() => data.value ?? [])

  /** Refused when another value is stored than `seen`, the one shown at the click (null: none). */
  async function upsertMetric(
    metricId: number,
    value: MetricValue,
    seen: MetricValue | null
  ): Promise<void> {
    const id = toValue(caseId)
    const key = queryKeys.caseMetrics(id)
    await unwrapSaved(
      await queryApi().caseMetrics.upsert(id, metricId, value, expectedMetric(seen, true)),
      'Another value was stored meanwhile, so yours was not saved.',
      () => refetchAfterWrite(key)
    )
    await refetchAfterWrite(key)
  }

  /** Refused when another value is stored than the one shown. */
  async function deleteMetric(metric: CaseMetricWithDefinition): Promise<void> {
    const id = toValue(caseId)
    const key = queryKeys.caseMetrics(id)
    await unwrapDeleted(
      await queryApi().caseMetrics.delete(id, metric.metric_id, expectedMetric(metric, false)),
      'metric',
      () => refetchAfterWrite(key)
    )
    await refetchAfterWrite(key)
  }

  async function createDefinition(
    name: string,
    valueType: 'numeric' | 'text' | 'date',
    unit: string,
    category: string
  ): Promise<MetricDefinition> {
    const key = queryKeys.metricDefinitions()
    const definition = unwrapIpcResult(
      await queryApi().caseMetrics.createDefinition(name, valueType, unit, category)
    )
    await refetchAfterWrite(key)
    return definition
  }

  return {
    definitions,
    metrics,
    isLoading: isPending,
    upsertMetric,
    deleteMetric,
    createDefinition
  }
}
