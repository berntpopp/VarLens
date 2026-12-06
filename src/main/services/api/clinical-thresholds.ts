/**
 * Calculate maximum delta score from SpliceAI predictions.
 * SpliceAI provides 4 delta scores for different splice site changes.
 *
 * @returns Maximum delta score (0-1)
 */
export function getSpliceAIMaxDelta(
  ds_ag: number | undefined,
  ds_al: number | undefined,
  ds_dg: number | undefined,
  ds_dl: number | undefined
): number | undefined {
  const scores = [ds_ag, ds_al, ds_dg, ds_dl].filter(
    (s): s is number => s !== undefined && s !== null && Number.isFinite(s)
  )

  if (scores.length === 0) return undefined

  return Math.max(...scores)
}
