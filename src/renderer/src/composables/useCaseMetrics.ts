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
import { NotSentError } from './annotation-messages'
import { caseMetricsQuery, metricDefinitionsQuery } from '../queries/case-metrics'
import { queryApi } from '../queries/gate'
import { refetchAfterWrite } from '../queries/invalidation'
import { queryKeys } from '../queries/keys'

const valueText = (value: MetricValue | null | undefined): string | null =>
  (value?.numeric_value ?? value?.text_value ?? value?.date_value)?.toString() ?? null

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
    const known = valueText(seen)
    const stored = unwrapIpcResult(await queryApi().caseMetrics.listForCase(id))
    const current = valueText(stored.find((metric) => metric.metric_id === metricId))
    if (current !== null && current !== known && current !== valueText(value)) {
      await refetchAfterWrite(key) // shows it
      throw new NotSentError('Another value was stored meanwhile, so yours was not saved.')
    }
    unwrapIpcResult(await queryApi().caseMetrics.upsert(id, metricId, value))
    await refetchAfterWrite(key)
  }

  async function deleteMetric(metricId: number): Promise<void> {
    const id = toValue(caseId)
    const key = queryKeys.caseMetrics(id)
    unwrapIpcResult(await queryApi().caseMetrics.delete(id, metricId))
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
