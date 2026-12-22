/**
 * When a numeric threshold filter is on, and with which value: the one place
 * the query parameters, the chips, the badges and the drawer summaries of both
 * views ask. An emptied number field may hold '' or NaN; that is "off".
 */
import { DOMAIN_CONFIG } from '../../../../shared/config/domain.config'

function finiteAtLeastZero(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Max gnomAD AF as a fraction. 0 is a real limit: only variants never seen in gnomAD. */
export function activeMaxGnomadAf(value: unknown): number | null {
  const af = finiteAtLeastZero(value)
  return af === null ? null : Math.min(af, 1)
}

/**
 * Max carrier frequency as a fraction. 0 is off, as in the backends: every
 * variant in the database has at least one carrier.
 */
export function activeMaxInternalAf(value: unknown): number | null {
  const af = finiteAtLeastZero(value)
  return af === null || af === 0 ? null : Math.min(af, 1)
}

/** Min CADD score; 0 is a real limit. Above the highest score the backends refuse the query. */
export function activeMinCadd(value: unknown): number | null {
  const cadd = finiteAtLeastZero(value)
  return cadd === null ? null : Math.min(cadd, DOMAIN_CONFIG.MAX_CADD_SCORE)
}
