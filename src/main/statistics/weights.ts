import { jStat } from 'jstat'
import type { SampleBurdenData, WeightScheme } from './types'

/**
 * Variant weight from the ALT allele frequency `maf` among the analysed
 * samples and an optional CADD score. The Beta(1,25) weight is defined on the
 * minor allele frequency, so it is taken at min(p, 1 - p).
 */
export function computeWeight(scheme: WeightScheme, maf: number, cadd: number | null): number {
  if (scheme === 'uniform') return 1.0

  const minorAf = Math.max(1e-8, Math.min(maf, 1 - maf))
  const betaWeight = jStat.beta.pdf(minorAf, 1, 25)

  if (scheme === 'beta_maf') return betaWeight

  const caddFactor = cadd !== null ? Math.min(cadd / 40, 1.0) : 1.0
  return betaWeight * caddFactor
}

/**
 * Burden score per sample: sum of weighted dosages. The samples of a gene share one frequency
 * and one CADD array, so the weights are computed once per variant, not once per sample.
 */
export function computeBurdenScores(samples: SampleBurdenData[], scheme: WeightScheme): number[] {
  let mafs: number[] | null = null
  let cadds: (number | null)[] | null = null
  let weights: number[] = []
  return samples.map((sample) => {
    if (sample.variant_mafs !== mafs || sample.variant_cadds !== cadds) {
      mafs = sample.variant_mafs
      cadds = sample.variant_cadds
      weights = mafs.map((maf, i) => computeWeight(scheme, maf, sample.variant_cadds[i]))
    }
    let burden = 0
    for (let i = 0; i < sample.dosages.length; i++) burden += weights[i] * sample.dosages[i]
    return burden
  })
}
