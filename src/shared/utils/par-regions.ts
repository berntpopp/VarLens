/**
 * Pseudoautosomal region (PAR) coordinates for GRCh37 and GRCh38.
 * Variants in PAR regions on chrX/chrY are treated as autosomal.
 */

import { normalizeContigName } from '../sql/chromosome-order'

interface Region {
  start: number
  end: number
}

interface BuildPARs {
  X: Region[]
  Y: Region[]
}

export const PAR_REGIONS: {
  GRCh38: BuildPARs
  GRCh37: BuildPARs
  'T2T-CHM13': BuildPARs
  [build: string]: BuildPARs | undefined
} = {
  GRCh38: {
    X: [
      { start: 10_001, end: 2_781_479 },
      { start: 155_701_383, end: 156_030_895 }
    ],
    Y: [
      { start: 10_001, end: 2_781_479 },
      { start: 56_887_903, end: 57_217_415 }
    ]
  },
  GRCh37: {
    X: [
      { start: 60_001, end: 2_699_520 },
      { start: 154_931_044, end: 155_260_560 }
    ],
    Y: [
      { start: 10_001, end: 2_649_520 },
      { start: 59_034_050, end: 59_363_566 }
    ]
  },
  'T2T-CHM13': {
    X: [
      { start: 1, end: 2_394_410 },
      { start: 153_925_834, end: 154_259_566 }
    ],
    Y: [
      { start: 1, end: 2_458_320 },
      { start: 62_122_809, end: 62_460_029 }
    ]
  }
}

/**
 * Check if a genomic position falls within a pseudoautosomal region.
 * PAR variants on chrX/chrY should be treated as autosomal (diploid in males).
 */
export function isInPAR(chr: string, pos: number, build: string): boolean {
  const normalized = normalizeContigName(chr)
  if (normalized !== 'X' && normalized !== 'Y') return false

  const buildPARs: BuildPARs | undefined = PAR_REGIONS[build]
  if (buildPARs == null) return false

  const regions = buildPARs[normalized as 'X' | 'Y']
  return regions.some((r) => pos >= r.start && pos <= r.end)
}

/**
 * Check if an interval (1-based, inclusive) counts as pseudoautosomal: at least
 * half of its bases lie in a PAR. An event that crosses the boundary has one
 * copy number for both parts, so the larger part decides which copy number is
 * normal for it.
 */
export function isMostlyInPAR(chr: string, start: number, end: number, build: string): boolean {
  const normalized = normalizeContigName(chr)
  if (normalized !== 'X' && normalized !== 'Y') return false
  const last = Math.max(start, end)
  const inside = (PAR_REGIONS[build]?.[normalized] ?? []).reduce(
    (sum, r) => sum + Math.max(0, Math.min(last, r.end) - Math.max(start, r.start) + 1),
    0
  )
  return inside * 2 >= last - start + 1
}

/**
 * Check if a chromosome is a sex chromosome (X or Y).
 */
export function isSexChromosome(chr: string): boolean {
  const normalized = normalizeContigName(chr)
  return normalized === 'X' || normalized === 'Y'
}
