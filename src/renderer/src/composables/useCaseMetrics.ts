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
import { NotSentError } from './annotation-messages'
import { useReadValue } from './read-values'
import { notDeleted, unwrapDeleted, unwrapSaved } from './refused-saves'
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

  const shown = useReadValue(
    () => data.value,
    () => toValue(caseId)
  )
  const readMetric = (metricId: number): CaseMetricWithDefinition | undefined =>
    shown.read()?.find((metric) => metric.metric_id === metricId)

  /** Refused when another value is stored than `seen`, the one shown at the click (null: none). */
  async function upsertMetric(
    metricId: number,
    value: MetricValue,
    seen: MetricValue | null
  ): Promise<void> {
    const id = toValue(caseId)
    const key = queryKeys.caseMetrics(id)
    const before = seen === null ? null : (readMetric(metricId) ?? null)
    const saved = await unwrapSaved(
      await queryApi().caseMetrics.upsert(id, metricId, value, expectedMetric(before, true)),
      'Another value was stored meanwhile, so yours was not saved.',
      () => refetchAfterWrite(key)
    )
    if (toValue(caseId) === id) {
      const own = { ...saved, metric_id: metricId } as CaseMetricWithDefinition
      shown.own((list) => [...list.filter((metric) => metric.metric_id !== metricId), own])
    }
    await refetchAfterWrite(key)
  }

  /** Refused when another value is stored than the one shown. */
  async function deleteMetric({ metric_id }: CaseMetricWithDefinition): Promise<void> {
    const id = toValue(caseId)
    const metric = readMetric(metric_id)
    if (metric === undefined) throw new NotSentError(notDeleted('metric')) // it has just come
    const key = queryKeys.caseMetrics(id)
    await unwrapDeleted(
      await queryApi().caseMetrics.delete(id, metric_id, expectedMetric(metric, false)),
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
