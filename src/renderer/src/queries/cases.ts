import { defineQueryOptions, useQueryCache } from '@pinia/colada'

import { unwrapIpcResult } from '../../../shared/types/errors'
import { queryApi } from './gate'
import { queryKeys } from './keys'

/** Ids of every case in the open database: the scope of the cohort view. */
export const caseIdsQuery = defineQueryOptions(() => ({
  key: queryKeys.caseIds(),
  query: async () => unwrapIpcResult(await queryApi().cases.list()).map((c) => c.id)
}))

/** Genome build of every case in the open database, by case id. */
export const caseBuildsQuery = defineQueryOptions(() => ({
  key: queryKeys.caseBuilds(),
  query: async () =>
    new Map(unwrapIpcResult(await queryApi().cases.list()).map((c) => [c.id, c.genome_build]))
}))

/** The stored cases changed: the lists of them are read again, now where they are shown. */
export function readChangedCases(): void {
  const cache = useQueryCache()
  for (const key of [queryKeys.caseIds(), queryKeys.caseBuilds()]) {
    void cache.invalidateQueries({ key, exact: true }).catch(() => undefined) // logged by the cache
  }
}

/**
 * This data of a case (null: of several) was changed elsewhere. What is on
 * screen is read again; the rest is forgotten.
 */
export function readChangedCaseData(
  caseId: number | null,
  data: 'comments' | 'metrics' | 'data-info'
): void {
  const cache = useQueryCache()
  if (data === 'metrics' && caseId === null) {
    void cache.invalidateQueries({ key: queryKeys.metricDefinitions() }).catch(() => undefined)
  }
  for (const entry of cache.getEntries({ key: queryKeys.root() })) {
    if (!queryKeys.isCaseData(entry.key, caseId, data)) continue
    if (entry.active)
      void cache.fetch(entry).catch(() => undefined) // logged by the cache
    else cache.remove(entry)
  }
}
