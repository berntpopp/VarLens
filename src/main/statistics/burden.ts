import type { LogisticBurdenResult, SampleBurdenData, WeightScheme } from './types'
import { hasCompleteCovariates } from './contingency'
import { checkPredictors } from './design'
import { computeBurdenScores } from './weights'
import { logisticRegression, firthLogisticRegression, type LogisticResult } from './logistic'

/**
 * Largest standard error (on the standardised scale of design.ts) of a trusted standard fit.
 * Beyond it, carriers are practically confined to one group and the Firth fit is used.
 */
const SEPARATION_SE = 100

export function logisticBurdenTest(
  samples: SampleBurdenData[],
  weightScheme: WeightScheme
): LogisticBurdenResult {
  // A sample lacking a selected covariate (NaN; null once serialised) must not enter the fit.
  // contingency.ts computes the frequencies over the same samples.
  const complete = samples.filter((s) => hasCompleteCovariates(s.covariate_values))
  const result = fitLogisticBurden(complete, weightScheme)
  const missing = samples.length - complete.length
  return missing > 0 ? { ...result, n_missing_covariate: missing } : result
}

export function noLogisticResult(warning: string, used_firth = false): LogisticBurdenResult {
  return {
    p_value: null,
    beta: null,
    se: null,
    ci_lower: null,
    ci_upper: null,
    used_firth,
    warning
  }
}

function fitLogisticBurden(
  samples: SampleBurdenData[],
  weightScheme: WeightScheme
): LogisticBurdenResult {
  if (samples.length === 0) return noLogisticResult('NO_SAMPLES')

  const burdens = computeBurdenScores(samples, weightScheme)
  const phenotypes = samples.map((s) => s.group)

  // A constant covariate (sex in a single-sex cohort) or one the others determine adds nothing
  // to the model but makes it unsolvable. Left out, the test is the one without it.
  const allCovariates = samples.map((s) => s.covariate_values)
  const { keptCovariates, droppedCovariates, burdenEstimable } = checkPredictors(
    burdens,
    allCovariates
  )
  const covariates = allCovariates.map((row) => keptCovariates.map((k) => row[k]))

  const result = ((): LogisticBurdenResult => {
    if (burdens.every((b) => b === 0)) return noLogisticResult('ZERO_BURDEN')
    if (!phenotypes.includes(1) || !phenotypes.includes(0)) return noLogisticResult('SINGLE_GROUP')
    if (!burdenEstimable) return noLogisticResult('COLLINEAR_BURDEN')
    return fitWithFirthFallback(burdens, phenotypes, covariates)
  })()
  return droppedCovariates.length > 0
    ? { ...result, dropped_covariates: droppedCovariates }
    : result
}

function fitWithFirthFallback(
  burdens: number[],
  phenotypes: number[],
  covariates: number[][]
): LogisticBurdenResult {
  const standard = logisticRegression(burdens, phenotypes, covariates)
  if (standard.converged && standard.bse_max <= SEPARATION_SE) {
    return { ...estimates(standard), used_firth: false, p_value_test: 'wald' }
  }

  const firth = firthLogisticRegression(burdens, phenotypes, covariates)
  if (!firth.converged) return noLogisticResult('FIRTH_CONVERGE_FAIL', true)
  return {
    ...estimates(firth),
    used_firth: true,
    p_value_test: 'penalized_likelihood_ratio',
    warning: standard.converged ? 'QUASI_SEPARATION' : 'PERFECT_SEPARATION'
  }
}

function estimates({
  p_value,
  beta,
  se,
  ci_lower,
  ci_upper
}: LogisticResult): Pick<
  LogisticBurdenResult,
  'p_value' | 'beta' | 'se' | 'ci_lower' | 'ci_upper'
> {
  return { p_value, beta, se, ci_lower, ci_upper }
}
