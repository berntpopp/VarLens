/**
 * Shared filter constants
 *
 * Extracted from FilterToolbar.vue and CohortFilterBar.vue to avoid duplication.
 * ACMG values use canonical sentence-case labels from domain.config.
 */
import {
  ACMG_CLASSIFICATIONS,
  ACMG_ABBREV,
  ACMG_COLORS
} from '../../../../shared/config/domain.config'

/**
 * ACMG classification filter options (short labels for chips), coloured like
 * the row chips.
 */
export const ACMG_FILTER_OPTIONS = ACMG_CLASSIFICATIONS.map((value) => ({
  value,
  label: ACMG_ABBREV[value],
  color: ACMG_COLORS[value]
}))

/**
 * ACMG classification filter options with full labels
 */
export const ACMG_FILTER_OPTIONS_LONG = ACMG_CLASSIFICATIONS.map((value) => ({
  value,
  label: value,
  color: ACMG_COLORS[value]
}))

/** HIGH/MOD/LOW chips; the values are the stored IMPACT levels. */
export const IMPACT_PRESETS = [
  { label: 'HIGH', value: 'HIGH', color: 'error' },
  { label: 'MOD', value: 'MODERATE', color: 'warning' },
  { label: 'LOW', value: 'LOW', color: 'info' }
] as const

/** Max gnomAD AF chips; the values are fractions. */
export const AF_PRESETS = [
  { label: '<= 1%', value: 0.01 },
  { label: '<= 0.1%', value: 0.001 },
  { label: '<= 0.01%', value: 0.0001 }
] as const

/** Min CADD chips. */
export const CADD_PRESETS = [
  { label: '>= 10', value: 10 },
  { label: '>= 15', value: 15 },
  { label: '>= 20', value: 20 },
  { label: '>= 25', value: 25 }
] as const

export { ACMG_CLASSIFICATIONS, ACMG_ABBREV }
