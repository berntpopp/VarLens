import { defineQueryOptions, useQueryCache } from '@pinia/colada'

import type { Tag } from '../../../shared/types/database-entities'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { ALWAYS_STALE } from './client'
import { canQuery, queryApi } from './gate'
import { queryKeys } from './keys'
import { areTagsShown, isBeingWritten, whileWriting } from './tag-use'

/** Every tag of the open database. */
export const tagListQuery = defineQueryOptions(() => ({
  key: queryKeys.tags(),
  query: async () => unwrapIpcResult(await queryApi().tags.list()),
  enabled: canQuery('workflow.tags'),
  staleTime: ALWAYS_STALE
}))

/** Tags assigned to one variant of one case. */
export const variantTagsQuery = defineQueryOptions(
  ({ caseId, variantId }: { caseId: number; variantId: number }) => ({
    key: queryKeys.variantTags(caseId, variantId),
    query: async () => unwrapIpcResult(await queryApi().tags.getVariantTags(caseId, variantId)),
    enabled: canQuery('workflow.tags'),
    staleTime: ALWAYS_STALE,
    // A table row shows this entry in place of the tags its page came with.
    gcTime: false
  })
)

/**
 * Refetch the tag list and, if tags were renamed or removed, where they are
 * assigned. Called after a write that has already succeeded, so a refetch that
 * fails (it is logged by the cache) must not fail the write.
 */
export async function invalidateTags(includeAssignments: boolean): Promise<void> {
  const cache = useQueryCache()
  await Promise.all([
    cache.invalidateQueries({ key: queryKeys.tags() }),
    includeAssignments &&
      cache.invalidateQueries({
        key: queryKeys.root(),
        predicate: (entry) => queryKeys.isVariantTags(entry.key)
      })
  ]).catch(() => undefined)
}

/**
 * The tags of a variant (null: of several, or in several cases) were changed
 * elsewhere. What is on screen is read again; the rest is forgotten.
 */
export function readChangedTags(caseId: number | null, variantId: number | null): void {
  const cache = useQueryCache()

  function readOrForget(ofCase: number, variant: number): void {
    const key = queryKeys.variantTags(ofCase, variant)
    if (isBeingWritten(key)) return // settling it reads the entry again
    const entry = cache.getEntries({ key, exact: true })[0]
    if (entry?.active === true || areTagsShown(ofCase, variant)) {
      const options = variantTagsQuery({ caseId: ofCase, variantId: variant })
      void cache.fetch(cache.ensure(options)).catch(() => undefined) // logged by the cache
    } else if (entry !== undefined) cache.remove(entry)
  }

  if (caseId !== null && variantId !== null) return readOrForget(caseId, variantId)
  for (const { key } of cache.getEntries({ key: queryKeys.root() })) {
    const [ofCase, variant] = [Number(key[3]), Number(key[5])]
    if (queryKeys.isVariantTags(key) && (caseId ?? ofCase) === ofCase) readOrForget(ofCase, variant)
  }
}

/**
 * Show a variant's new tags at once and run the write behind them. The latest
 * write of a variant settles it: on failure its previous tags come back, and
 * either way the server's answer is then fetched (even for a row whose entry
 * no component watches), which also corrects an older overlapping write that
 * failed. An older write settling does nothing, so it never shows a read taken
 * before the newer write landed. The key is fixed when the write starts, so a
 * write that settles after another database was opened can only reach the old
 * database's entry.
 */
export async function writeVariantTags(
  target: { caseId: number; variantId: number },
  next: Tag[],
  run: () => Promise<unknown>
): Promise<void> {
  const cache = useQueryCache()
  const options = variantTagsQuery(target)
  const key = options.key
  const previous = cache.getQueryData<Tag[]>(key) ?? []

  // A read still in flight would overwrite the optimistic value when it lands.
  cache.cancelQueries({ key, exact: true })
  cache.setQueryData(key, next)
  let failed = false
  try {
    await whileWriting(key, run)
  } catch (error) {
    failed = true
    throw error
  } finally {
    if (cache.getQueryData(key) === next) {
      if (failed) cache.setQueryData(key, previous)
      cache.ensure(options) // an entry made by setQueryData has no query to refetch with
      void cache.invalidateQueries({ key, exact: true }, 'all').catch(() => undefined)
    }
  }
}
