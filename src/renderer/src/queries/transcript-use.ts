/**
 * Which variants are on screen with fields of their selected transcript: what
 * `readChangedTranscripts` has to know. No transcripts are kept here; those are
 * in the query cache.
 */
import { onScopeDispose } from 'vue'
import type { Variant } from '../../../shared/types/api'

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

export const isVariantShown = (variantId: number): boolean =>
  [...followers].some(({ isShown }) => isShown(variantId))

export function showTranscript(variantId: number, fields: TranscriptFields): void {
  for (const { isShown, show } of followers) if (isShown(variantId)) show(variantId, fields)
}
