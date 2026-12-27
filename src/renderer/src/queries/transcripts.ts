import { defineQueryOptions, useQueryCache } from '@pinia/colada'

import { unwrapIpcResult } from '../../../shared/types/errors'
import {
  canonicalizeTranscriptSemantics,
  type TranscriptAnnotation
} from '../../../shared/types/transcript'
import { ALWAYS_STALE } from './client'
import { queryApi } from './gate'
import { queryKeys } from './keys'
import { isVariantShown, showTranscript, type TranscriptFields } from './transcript-use'

/** The transcripts stored for one variant; `null` reads nothing. */
export const transcriptsQuery = defineQueryOptions((variantId: number | null) => ({
  key: queryKeys.transcripts(variantId ?? 0),
  query: async () => unwrapIpcResult(await queryApi().transcripts.list(variantId ?? 0)),
  enabled: variantId !== null,
  staleTime: ALWAYS_STALE
}))

/** Another transcript was selected: shows what was just read of it. */
export function showSelectedTranscript(
  variantId: number,
  transcripts: readonly TranscriptAnnotation[] | undefined
): void {
  const selected = transcripts?.find((transcript) => transcript.is_selected)
  if (selected === undefined) return
  const { transcript_id, gene_symbol, consequence, func, cdna, aa_change } = selected
  const fields: TranscriptFields = {
    transcript: transcript_id,
    gene_symbol,
    ...canonicalizeTranscriptSemantics(consequence, func),
    cdna,
    aa_change,
    hpo_sim_score: selected.hpo_sim_score,
    moi: selected.moi
  }
  showTranscript(variantId, fields)
}

/**
 * Another transcript of this variant (null: of any) was selected elsewhere.
 * What is on screen is read again; a hidden list is read when it is opened.
 */
export function readChangedTranscripts(variantId: number | null): void {
  const cache = useQueryCache()
  const readAgain = async (id: number): Promise<void> => {
    const entry = cache.ensure(transcriptsQuery(id))
    await cache.fetch(entry)
    // Not once another database was opened: there, the id names another variant.
    if (entry.key[1] === queryKeys.root()[1]) showSelectedTranscript(id, entry.state.value.data)
  }
  const shown = cache
    .getEntries({ key: queryKeys.root(), active: true })
    .filter(({ key }) => queryKeys.isTranscripts(key) && key[3] !== 0)
    .map(({ key }) => Number(key[3]))
  const ids =
    variantId === null
      ? shown
      : shown.includes(variantId) || isVariantShown(variantId)
        ? [variantId]
        : []
  for (const id of ids) void readAgain(id).catch(() => undefined) // logged by the cache
}
