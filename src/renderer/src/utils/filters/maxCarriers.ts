/**
 * Carrier cap ("seen in at most N cases", #455): the one place that decides
 * when the cap is on and how it reads. Shared by the case and the cohort view.
 */

/** Highest cap; far above any number of cases. */
export const MAX_CARRIERS = 1_000_000

/** The cap when it is on: a whole number of cases, at least 1. Anything else is off. */
export function activeMaxCarriers(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
    ? Math.min(value, MAX_CARRIERS)
    : null
}

/** Chip and summary text, for example "≤ 3 cases". */
export function maxCarriersLabel(cap: number): string {
  return `≤ ${cap} ${cap === 1 ? 'case' : 'cases'}`
}
