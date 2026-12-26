import type { LogisticBurdenResult, SampleBurdenData, WeightScheme } from './types'
import { hasCompleteCovariates } from './contingency'
import { checkPredictors } from './design'
import { computeBurdenScores } from './weights'
import { firthLogisticRegression } from './logistic'

/** Firth logistic regression of the group on the burden score, the same test for every gene. */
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

export function noLogisticResult(warning: string): LogisticBurdenResult {
  return {
    p_value: null,
    beta: null,
    se: null,
    wald_ci_lower: null,
    wald_ci_upper: null,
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
    return (
      firthLogisticRegression(burdens, phenotypes, covariates) ??
      noLogisticResult('FIRTH_CONVERGE_FAIL')
    )
  })()
  return droppedCovariates.length > 0
    ? { ...result, dropped_covariates: droppedCovariates }
    : result
}
