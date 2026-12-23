import { onScopeDispose } from 'vue'
import { defineQueryOptions, useQueryCache } from '@pinia/colada'

import type { Variant } from '../../../shared/types/api'
import { unwrapIpcResult } from '../../../shared/types/errors'
import {
  canonicalizeTranscriptSemantics,
  type TranscriptAnnotation
} from '../../../shared/types/transcript'
import { ALWAYS_STALE } from './client'
import { queryApi } from './gate'
import { queryKeys } from './keys'

/** The transcripts stored for one variant; `null` reads nothing. */
export const transcriptsQuery = defineQueryOptions((variantId: number | null) => ({
  key: queryKeys.transcripts(variantId ?? 0),
  query: async () => unwrapIpcResult(await queryApi().transcripts.list(variantId ?? 0)),
  enabled: variantId !== null,
  staleTime: ALWAYS_STALE
}))

/** The columns of a variant that a switch of its transcript replaces. */
export type TranscriptFields = Pick<
  Variant,
  | 'transcript'
  | 'gene_symbol'
  | 'consequence'
  | 'func'
  | 'cdna'
  | 'aa_change'
  | 'hpo_sim_score'
  | 'moi'
>

interface Follower {
  isShown: (variantId: number) => boolean
  show: (variantId: number, fields: TranscriptFields) => void
}
const followers = new Set<Follower>()

/** For what shows variants by itself: gets the new fields when another transcript was selected. */
export function followTranscripts(follower: Follower): void {
  followers.add(follower)
  onScopeDispose(() => followers.delete(follower))
}

/** These rows with the new fields in one of them; the same ones when it has them already. */
export function withTranscript<T extends { id: number; transcript?: string | null }>(
  rows: T[],
  variantId: number,
  fields: TranscriptFields
): T[] {
  const isOld = (row: T): boolean => row.id === variantId && row.transcript !== fields.transcript
  return rows.some(isOld) ? rows.map((row) => (isOld(row) ? { ...row, ...fields } : row)) : rows
}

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
  for (const { isShown, show } of followers) if (isShown(variantId)) show(variantId, fields)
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
  const isFollowed = (id: number): boolean => [...followers].some(({ isShown }) => isShown(id))
  const ids =
    variantId === null
      ? shown
      : shown.includes(variantId) || isFollowed(variantId)
        ? [variantId]
        : []
  for (const id of ids) void readAgain(id).catch(() => undefined) // logged by the cache
}
