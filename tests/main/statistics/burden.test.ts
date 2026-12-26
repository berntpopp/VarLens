import { describe, it, expect } from 'vitest'
import { logisticBurdenTest } from '../../../src/main/statistics/burden'
import type {
  AssociationConfig,
  SampleBurdenData,
  WeightScheme
} from '../../../src/main/statistics/types'
import lrtRef from '../../fixtures/golden/firth-lrt-reference.json'
import {
  buildCovariateMap,
  type AssociationVariantRow,
  type CaseMetaRow
} from '../../../src/main/statistics/contingency'
import { computeGeneAssociation } from '../../../src/main/statistics/gene-tests'
import { finalizeAssociationResults } from '../../../src/main/statistics/finalize'
import { computeWeight } from '../../../src/main/statistics/weights'
import { buildGeneContingencyData } from './support/association-build'

function makeSample(group: 0 | 1, dosages: number[], mafs: number[]): SampleBurdenData {
  return {
    group,
    dosages,
    variant_mafs: mafs,
    variant_cadds: dosages.map(() => null),
    covariate_values: []
  }
}

describe('logisticBurdenTest', () => {
  it('returns NO_SAMPLES warning for empty input', () => {
    const result = logisticBurdenTest([], 'uniform')
    expect(result.warning).toBe('NO_SAMPLES')
    expect(result.p_value).toBeNull()
  })

  it('returns ZERO_BURDEN when no variants qualify', () => {
    const samples: SampleBurdenData[] = [
      makeSample(1, [0, 0], [0.01, 0.02]),
      makeSample(0, [0, 0], [0.01, 0.02])
    ]
    const result = logisticBurdenTest(samples, 'uniform')
    expect(result.warning).toBe('ZERO_BURDEN')
  })

  it('tests a gene with carriers in both groups', () => {
    const samples: SampleBurdenData[] = []
    // Group A: higher burden
    for (let i = 0; i < 20; i++) {
      samples.push(makeSample(1, [i % 3 === 0 ? 1 : 0, i % 2 === 0 ? 1 : 0], [0.01, 0.02]))
    }
    // Group B: lower burden
    for (let i = 0; i < 20; i++) {
      samples.push(makeSample(0, [i % 5 === 0 ? 1 : 0, 0], [0.01, 0.02]))
    }
    const result = logisticBurdenTest(samples, 'uniform')
    expect(result.beta).toBeGreaterThan(0)
    expect(result.p_value).toBeLessThan(0.05)
  })

  it('tests a gene that separates the groups', () => {
    const samples: SampleBurdenData[] = [
      makeSample(1, [2], [0.01]),
      makeSample(1, [1], [0.01]),
      makeSample(1, [3], [0.01]),
      makeSample(0, [0], [0.01]),
      makeSample(0, [0], [0.01]),
      makeSample(0, [0], [0.01]),
      makeSample(0, [0], [0.01]),
      makeSample(0, [0], [0.01])
    ]
    const result = logisticBurdenTest(samples, 'uniform')
    expect(result.p_value).toBeLessThan(0.05)
    expect(result.warning).toBeUndefined()
  })
})

describe('covariates without information of their own', () => {
  // 100 cases (20 carriers) v 100 controls (7 carriers).
  const cohort = (covariates: (i: number) => number[]): SampleBurdenData[] =>
    Array.from({ length: 200 }, (_, i) => ({
      ...makeSample(i < 100 ? 1 : 0, [(i < 100 ? i % 5 === 0 : i % 15 === 0) ? 1 : 0], [0.05]),
      covariate_values: covariates(i)
    }))
  const age = (i: number): number => 30 + ((i * 7) % 40)
  const without = logisticBurdenTest(
    cohort(() => []),
    'uniform'
  )
  const withAge = logisticBurdenTest(
    cohort((i) => [age(i)]),
    'uniform'
  )

  it('uses the fit without a constant covariate instead of losing the p-value', () => {
    const reference = lrtRef.find((ref) => ref.name === '20/100 v 7/100')!
    expect(without.p_value).toBeCloseTo(reference.lrt_p_value, 9)
    // All male, all female, all of unknown sex, one age, a constant that rounds.
    for (const constant of [1, 0, 0.5, 40, 0.1]) {
      const result = logisticBurdenTest(
        cohort(() => [constant]),
        'uniform'
      )
      expect(result).toEqual({ ...without, dropped_covariates: [0] })
    }
  })

  it('drops the later of two collinear covariates and keeps the informative one', () => {
    expect(withAge.p_value).not.toBeNull()
    expect(
      logisticBurdenTest(
        cohort((i) => [1, age(i), 12 * age(i) + 3]),
        'uniform'
      )
    ).toEqual({ ...withAge, dropped_covariates: [0, 2] })
  })

  it('keeps a covariate that equals the group, and one with a tiny or huge unit', () => {
    const separating = logisticBurdenTest(
      cohort((i) => [i < 100 ? 1 : 0]),
      'uniform'
    )
    expect(separating.dropped_covariates).toBeUndefined()
    expect(separating.p_value).not.toBeNull()
    for (const unit of [1e-9, 1e9]) {
      const scaled = logisticBurdenTest(
        cohort((i) => [age(i) * unit]),
        'uniform'
      )
      expect(scaled.dropped_covariates).toBeUndefined()
      expect(scaled.p_value).toBeCloseTo(withAge.p_value!, 9)
    }
  })

  it('names a burden that nothing can separate from the covariates', () => {
    const everyoneCarries = cohort(() => []).map((s) => ({ ...s, dosages: [1] }))
    expect(logisticBurdenTest(everyoneCarries, 'uniform')).toMatchObject({
      p_value: null,
      warning: 'COLLINEAR_BURDEN'
    })
    const burdenIsCovariate = cohort(() => []).map((s) => ({ ...s, covariate_values: s.dosages }))
    expect(logisticBurdenTest(burdenIsCovariate, 'uniform').warning).toBe('COLLINEAR_BURDEN')
  })
})

describe('scale of the burden score', () => {
  // ALT allele frequency 0.3 to 0.5: Beta(1, 25) weights of 1e-3 to 1e-6.
  const common = (maf: number): SampleBurdenData[] =>
    Array.from({ length: 200 }, (_, i) => {
      const u = ((i * 7919 + 13) % 1009) / 1009
      const f = Math.min(0.95, maf * (i < 100 ? 1.25 : 0.75))
      return makeSample(i < 100 ? 1 : 0, [u < f * f ? 2 : u < 2 * f - f * f ? 1 : 0], [maf])
    })

  it.each([0.01, 0.1, 0.3, 0.4, 0.5])(
    'one variant at %s has the same p-value with every weight',
    (maf) => {
      const samples = common(maf)
      const uniform = logisticBurdenTest(samples, 'uniform')
      const weighted = logisticBurdenTest(samples, 'beta_maf')
      expect(weighted.p_value! / uniform.p_value!).toBeCloseTo(1, 8)
      // The effect stays per unit of the burden score.
      const weight = computeWeight('beta_maf', maf, null)
      expect((weighted.beta! * weight) / uniform.beta!).toBeCloseTo(1, 8)
      expect((weighted.se! * weight) / uniform.se!).toBeCloseTo(1, 8)
    }
  )
})

describe('ranking of genes', () => {
  const [CASES, CONTROLS] = [50, 200]
  /** p of a gene with this many carriers; covariates by sample index. */
  const p = (
    casesWith: number,
    controlsWith: number,
    scheme: WeightScheme = 'uniform',
    covariates: (i: number) => number[] = () => []
  ): number => {
    const samples = Array.from({ length: CASES + CONTROLS }, (_, i) => {
      const group = i < CASES ? 1 : 0
      const carrier = group === 1 ? i < casesWith : i - CASES < controlsWith
      const maf = (casesWith + controlsWith) / (2 * (CASES + CONTROLS))
      return {
        ...makeSample(group, [carrier ? 1 : 0], [maf]),
        covariate_values: covariates(i)
      }
    })
    return logisticBurdenTest(samples, scheme).p_value!
  }
  const ageAndSex = (i: number): number[] => [30 + ((i * 37) % 50), (i * 7) % 3 === 0 ? 1 : 0]

  // A Wald test for genes with carriers in both groups gave 8 v 1 a p of 7.1e-4, behind 4 v 0.
  it('one control carrier does not put a strong gene behind a weak one', () => {
    const ranked = [
      [8, 0],
      [8, 1],
      [8, 2],
      [6, 1],
      [4, 0],
      [3, 0]
    ] as const
    const pValues = ranked.map(([a, b]) => p(a, b))
    expect(pValues).toEqual([...pValues].sort((x, y) => x - y))
    expect(p(8, 1)).toBeLessThan(p(4, 0) / 10)
  })

  it.each([
    ['uniform', 'uniform', undefined],
    ['beta weights', 'beta_maf', undefined],
    ['covariates', 'uniform', ageAndSex],
    ['beta weights and covariates', 'beta_maf', ageAndSex]
  ] as const)(
    'more case carriers rank higher, more control carriers lower (%s)',
    (_, scheme, covariates) => {
      for (let controls = 0; controls <= 5; controls++) {
        // From the first count that is enriched in cases.
        for (let cases = 1 + Math.ceil((controls * CASES) / CONTROLS); cases <= 14; cases++) {
          const here = p(cases, controls, scheme, covariates)
          expect(p(cases + 1, controls, scheme, covariates)).toBeLessThan(here)
          expect(p(cases + 2, controls + 1, scheme, covariates)).toBeGreaterThan(
            p(cases + 2, controls, scheme, covariates)
          )
        }
      }
    }
  )

  it('matches the reference for private variants in cases and a shared one in controls', () => {
    // Beta weights of 23.8 and 15.4 per carrier. The Wald test gave 5.1e-3.
    const reference = lrtRef.find((ref) => ref.name === 'private v shared variants, beta weights')!
    const mafs = [...Array(10).fill(1 / 500), 10 / 500] as number[]
    const samples = Array.from({ length: 250 }, (_, i) =>
      makeSample(
        i < 50 ? 1 : 0,
        mafs.map((_maf, v) => ((v < 10 ? i === v : i >= 50 && i < 60) ? 1 : 0)),
        mafs
      )
    )
    const result = logisticBurdenTest(samples, 'beta_maf')
    expect(result.p_value! / reference.lrt_p_value).toBeCloseTo(1, 6)
    expect(result.beta! / reference.beta).toBeCloseTo(1, 6)
  })

  it('a single carrier gives a weak p-value, not a missing one', () => {
    expect(p(1, 0, 'beta_maf')).toBeGreaterThan(0.05)
    expect(p(1, 0, 'beta_maf')).toBeLessThan(1)
  })

  it('a gene without carriers or with carriers only has no p-value and no estimate', () => {
    const none = { p_value: null, beta: null, se: null, wald_ci_lower: null, wald_ci_upper: null }
    const gene = (dosage: number): SampleBurdenData[] =>
      Array.from({ length: 20 }, (_, i) => makeSample(i < 10 ? 1 : 0, [dosage], [0.1]))
    expect(logisticBurdenTest(gene(0), 'uniform')).toEqual({ ...none, warning: 'ZERO_BURDEN' })
    expect(logisticBurdenTest(gene(1), 'uniform')).toEqual({ ...none, warning: 'COLLINEAR_BURDEN' })
  })
})

describe('missing covariates (#499)', () => {
  const config: AssociationConfig = {
    groupA_ids: [],
    groupB_ids: [],
    primary_test: 'logistic_burden',
    weight_scheme: 'uniform',
    covariates: ['age', 'bmi'],
    filters: {},
    max_threads: 1
  }

  // 20 cases (ids 1-20) vs 20 controls (ids 21-40), ages 30-69 in both groups, carriers enriched in cases.
  const ids = Array.from({ length: 40 }, (_, i) => i + 1)
  const meta = ids.map((id) => ({ case_id: id, sex: null, age: 30 + ((id * 7) % 40) }))
  const metrics = ids.map((id) => ({ case_id: id, name: 'bmi', numeric_value: 20 + (id % 7) }))
  const rowsFor = (caseIds: number[]): AssociationVariantRow[] =>
    caseIds
      .filter((id) => (id <= 20 ? id % 2 === 0 : id % 5 === 0))
      .map((id) => ({
        gene_symbol: 'GENE1',
        case_id: id,
        variant_key: '1:100:A:T',
        gt_num: '0/1',
        dosage: 1,
        gnomad_af: null,
        cadd: null
      }))

  function run(groupA: number[], groupB: number[], metaRows: CaseMetaRow[], metricRows = metrics) {
    const all = [...groupA, ...groupB]
    const covariates = buildCovariateMap(all, config.covariates, metaRows, metricRows)
    const genes = buildGeneContingencyData(rowsFor(all), groupA, groupB, covariates)
    return finalizeAssociationResults(
      genes.map((gene) => computeGeneAssociation(gene, 'uniform')),
      config,
      Date.now()
    )
  }

  const groupA = ids.slice(0, 20)
  const groupB = ids.slice(20)
  const complete = run(groupA, groupB, meta)

  it('reports nothing when every sample has its covariates', () => {
    expect(complete.results[0].logistic_burden.beta).not.toBeNull()
    expect(complete.warnings).toEqual([])
  })

  it('excludes a sample without an age instead of analysing it as age 0', () => {
    // Case 41: a carrier in group A whose age was never recorded.
    const withMissing = run(
      [...groupA, 41],
      groupB,
      [...meta, { case_id: 41, sex: null, age: null }],
      [...metrics, { case_id: 41, name: 'bmi', numeric_value: 22 }]
    )

    expect(withMissing.results[0].logistic_burden.beta).toBe(
      complete.results[0].logistic_burden.beta
    )
    expect(withMissing.results[0].logistic_burden.p_value).toBe(
      complete.results[0].logistic_burden.p_value
    )
    // Fisher's test needs no covariates and still counts the sample.
    expect(withMissing.results[0].groupA_total).toBe(21)
    expect(withMissing.warnings).toEqual([
      expect.stringMatching(/^1 sample\(s\) lack a selected covariate/)
    ])
  })

  it('warns once per run about a dropped covariate, and tests every gene without it', () => {
    const sexConfig: AssociationConfig = { ...config, covariates: ['sex', 'age'] }
    const metaRows = meta.map((row) => ({ ...row, sex: 'female' }))
    const twoGenes = [
      ...rowsFor(ids),
      ...rowsFor(ids).map((row) => ({ ...row, gene_symbol: 'GENE2', variant_key: '2:200:A:T' }))
    ]
    const covariates = buildCovariateMap(ids, sexConfig.covariates, metaRows, [])
    const { results, warnings } = finalizeAssociationResults(
      buildGeneContingencyData(twoGenes, groupA, groupB, covariates).map((gene) =>
        computeGeneAssociation(gene, 'uniform')
      ),
      sexConfig,
      Date.now()
    )
    expect(results.map((r) => r.logistic_burden.p_value)).not.toContain(null)
    expect(warnings).toEqual([expect.stringMatching(/^Covariate\(s\) sex left out/)])
  })

  it('excludes a sample without a selected metric value', () => {
    const withMissing = run([...groupA, 41], groupB, [...meta, { case_id: 41, sex: null, age: 50 }])

    expect(withMissing.results[0].logistic_burden.beta).toBe(
      complete.results[0].logistic_burden.beta
    )
    expect(withMissing.warnings).toEqual([
      expect.stringMatching(/^1 sample\(s\) lack a selected covariate/)
    ])
  })

  it('frequencies and weights describe the tested samples (#520)', () => {
    // Case 41: a homozygous carrier in group A whose age and metric were never recorded.
    const carrier41: AssociationVariantRow = {
      gene_symbol: 'GENE1',
      case_id: 41,
      variant_key: '1:100:A:T',
      gt_num: '1/1',
      dosage: 2,
      gnomad_af: null,
      cadd: null
    }
    const gene = (a: number[], metaRows: CaseMetaRow[], extra: AssociationVariantRow[] = []) => {
      const all = [...a, ...groupB]
      const covariates = buildCovariateMap(all, config.covariates, metaRows, metrics)
      return buildGeneContingencyData([...rowsFor(all), ...extra], a, groupB, covariates)[0]
    }

    const reference = gene(groupA, meta)
    const withMissing = gene(
      [...groupA, 41],
      [...meta, { case_id: 41, sex: null, age: null }],
      [carrier41]
    )

    expect(withMissing.samples[0].variant_mafs).toEqual(reference.samples[0].variant_mafs)
    expect(logisticBurdenTest(withMissing.samples, 'beta_maf').beta).toBe(
      logisticBurdenTest(reference.samples, 'beta_maf').beta
    )
    // Fisher's test needs no covariates and still counts the sample.
    expect(withMissing.groupA_carrier_count).toBe(reference.groupA_carrier_count + 1)
  })

  it('CADD weights exclude samples missing a selected covariate', () => {
    const rows = rowsFor(ids).map((row) => ({ ...row, cadd: 20 }))
    const covariates = buildCovariateMap([...ids, 41], config.covariates, meta, metrics)
    const reference = buildGeneContingencyData(rows, groupA, groupB, covariates)[0]
    const withMissing = buildGeneContingencyData(
      [...rows, { ...rows[0], case_id: 41, cadd: 40 }],
      [...groupA, 41],
      groupB,
      covariates
    )[0]

    expect(withMissing.samples[0].variant_cadds).toEqual([20])
    expect(logisticBurdenTest(withMissing.samples, 'beta_maf_cadd').beta).toBe(
      logisticBurdenTest(reference.samples, 'beta_maf_cadd').beta
    )
  })
})
