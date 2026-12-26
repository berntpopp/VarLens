/**
 * VCF genotype parser
 *
 * Extracts per-sample GT/GQ/DP/AD/PS fields from VCF FORMAT+sample columns.
 * Pure functions with no side effects.
 */

import type { GenotypeData } from './types'
import { MAX_VCF_ALT_ALLELES, splitBounded, VcfResourceLimitError } from './vcf-resource-limits'

/**
 * Parse genotype data from sample values using FORMAT field order.
 *
 * @param sampleValues - Colon-split values for one sample (e.g. ["0/1", "99", "45", "22,23"])
 * @param formatFields - FORMAT field order (e.g. ["GT", "GQ", "DP", "AD"])
 * @param altAlleleIndex - 1-based index of ALT allele for multi-allelic AD extraction (default 1)
 * @param adNumber - Header-declared Number for AD. Only A/R vectors have
 *   allele-depth semantics; missing declarations default to conventional R.
 * @returns Parsed genotype data
 */
export function parseGenotype(
  sampleValues: string[],
  formatFields: string[],
  altAlleleIndex: number = 1,
  adNumber: string = 'R',
  adTotal?: number | null
): GenotypeData {
  // Linear scan over FORMAT fields (typically 4-8 elements) avoids allocating a Map per variant
  let gtIdx: number | undefined
  let gqIdx: number | undefined
  let dpIdx: number | undefined
  let psIdx: number | undefined
  let adIdx: number | undefined
  for (let i = 0; i < formatFields.length; i++) {
    switch (formatFields[i]) {
      case 'GT':
        gtIdx = i
        break
      case 'GQ':
        gqIdx = i
        break
      case 'DP':
        dpIdx = i
        break
      case 'PS':
        psIdx = i
        break
      case 'AD':
        adIdx = i
        break
    }
  }

  // Extract GT
  const gt = gtIdx !== undefined && gtIdx < sampleValues.length ? sampleValues[gtIdx] : '.'

  // Extract GQ
  const gq = parseQualityField(gqIdx, sampleValues)

  // Extract DP
  const dp = parseQualityField(dpIdx, sampleValues)

  // Extract PS (phase set id; Number=1 Integer, missing → null)
  const ps = parseIntField(psIdx, sampleValues)

  // Extract AD (comma-separated: ref,alt1[,alt2,...])
  let adRef: number | null = null
  let adAlt: number | null = null

  if (
    (adNumber === 'A' || adNumber === 'R') &&
    adIdx !== undefined &&
    adIdx < sampleValues.length
  ) {
    const adStr = sampleValues[adIdx]
    if (adStr !== '.' && adStr !== '') {
      const adParts = splitBounded(adStr, ',', MAX_VCF_ALT_ALLELES + 1)
      if (adParts === null) {
        throw new VcfResourceLimitError(`AD has more than ${MAX_VCF_ALT_ALLELES + 1} allele depths`)
      }
      if (adParts.length >= 2) {
        adRef = parseNonNegativeInteger(adParts[0])
        adAlt = parseNonNegativeInteger(adParts[altAlleleIndex] ?? '')
      }
    }
  }

  // Compute allele balance against full unsplit site AD total on multiallelic sites when provided
  let ab: number | null = null
  if (adRef !== null && adAlt !== null) {
    const total = adTotal !== undefined && adTotal !== null && adTotal > 0 ? adTotal : adRef + adAlt
    if (total > 0) {
      ab = adAlt / total
    }
  }

  return { gt, gq, dp, adRef, adAlt, ab, ps }
}

/** Sum all numeric entries of a VCF FORMAT AD vector (ref + all alt alleles). */
export function sumAdVector(adStr: string | undefined): number | null {
  if (adStr === undefined || adStr === '.' || adStr === '') return null
  const parts = splitBounded(adStr, ',', MAX_VCF_ALT_ALLELES + 1)
  if (parts === null || parts.length < 2) return null
  let sum = 0
  let count = 0
  for (const part of parts) {
    const n = parseNonNegativeInteger(part)
    if (n !== null) {
      sum += n
      count++
    }
  }
  return count >= 2 ? sum : null
}

/**
 * Parse an integer field from sample values.
 * Returns null for missing values (".") or invalid numbers.
 */
function parseIntField(fieldIdx: number | undefined, sampleValues: string[]): number | null {
  if (fieldIdx === undefined || fieldIdx >= sampleValues.length) return null
  const val = sampleValues[fieldIdx]
  if (val === '.' || val === '') return null
  return parseNonNegativeInteger(val)
}

/**
 * GQ or DP. Both are whole numbers by the VCF specification, but freeBayes and
 * others write decimals. Rounded down, so a call never reads better than its
 * caller says and still fails the `minGq` it would fail unrounded.
 */
function parseQualityField(fieldIdx: number | undefined, sampleValues: string[]): number | null {
  if (fieldIdx === undefined || fieldIdx >= sampleValues.length) return null
  const val = sampleValues[fieldIdx]
  if (!/^\d+(?:\.\d*)?(?:[eE][+-]?\d+)?$/.test(val)) return null
  const parsed = Math.floor(Number(val))
  return Number.isSafeInteger(parsed) ? parsed : null
}

function parseNonNegativeInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}
