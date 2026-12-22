/**
 * Design matrix of the burden regressions: intercept, burden, covariates.
 *
 * Every predictor is centred and scaled to unit spread. That changes neither the fit nor the
 * p-value (the Firth penalty shifts by a constant), but convergence and the separation check
 * no longer depend on the unit of a covariate or on the burden weights.
 */

/** Spread left after removing the other predictors, relative to the predictor's own spread. */
const COLLINEAR_TOLERANCE = 1e-6
/** Spread relative to the largest value below which a predictor counts as constant. */
const CONSTANT_TOLERANCE = 1e-12

export interface Design {
  /** Row-major n x p matrix: intercept, standardised burden, standardised covariates. */
  X: Float64Array
  n: number
  p: number
  /** Standard deviation of the burden: divides the standardised coefficient and its SE. */
  burdenScale: number
}

/** `values` centred with unit spread, or null when they are all the same. */
function standardise(values: ArrayLike<number>): { z: Float64Array; sd: number } | null {
  const n = values.length
  let mean = 0
  let largest = 0
  for (let i = 0; i < n; i++) {
    mean += values[i] / n
    largest = Math.max(largest, Math.abs(values[i]))
  }
  let sumOfSquares = 0
  for (let i = 0; i < n; i++) sumOfSquares += (values[i] - mean) ** 2
  const sd = Math.sqrt(sumOfSquares / n)
  if (!(sd > CONSTANT_TOLERANCE * largest)) return null
  return { z: Float64Array.from(values, (value) => (value - mean) / sd), sd }
}

/** Unit vector of what `basis` does not explain of the standardised column, or null if nothing. */
function independentPart(z: Float64Array, basis: Float64Array[]): Float64Array | null {
  const rest = Float64Array.from(z, (value) => value / Math.sqrt(z.length))
  // Twice: one Gram-Schmidt pass loses orthogonality for nearly collinear columns.
  for (let pass = 0; pass < 2; pass++) {
    for (const unit of basis) {
      let dot = 0
      for (let i = 0; i < rest.length; i++) dot += rest[i] * unit[i]
      for (let i = 0; i < rest.length; i++) rest[i] -= dot * unit[i]
    }
  }
  const norm = Math.sqrt(rest.reduce((sum, value) => sum + value * value, 0))
  return norm > COLLINEAR_TOLERANCE ? rest.map((value) => value / norm) : null
}

export interface PredictorCheck {
  /** Indices of the covariates to keep, in selection order. */
  keptCovariates: number[]
  /** Constant covariates, and those the intercept and the covariates before them determine. */
  droppedCovariates: number[]
  /** False when the burden is constant or determined by the covariates: no effect to estimate. */
  burdenEstimable: boolean
}

/** Which predictors carry information of their own. Depends on the samples only, not on the outcome. */
export function checkPredictors(burden: number[], covariates: number[][]): PredictorCheck {
  const basis: Float64Array[] = []
  const addsInformation = (values: ArrayLike<number>): boolean => {
    const column = standardise(values)
    const part = column === null ? null : independentPart(column.z, basis)
    if (part !== null) basis.push(part)
    return part !== null
  }
  const keptCovariates: number[] = []
  const droppedCovariates: number[] = []
  for (let k = 0; k < (covariates[0]?.length ?? 0); k++) {
    const kept = addsInformation(covariates.map((row) => row[k]))
    ;(kept ? keptCovariates : droppedCovariates).push(k)
  }
  return { keptCovariates, droppedCovariates, burdenEstimable: addsInformation(burden) }
}

/** Null when a predictor is constant, so the matrix has no full rank. */
export function buildDesign(burden: number[], covariates?: number[][]): Design | null {
  const n = burden.length
  const covariateCount = covariates?.[0]?.length ?? 0
  const columns = [
    standardise(burden),
    ...Array.from({ length: covariateCount }, (_, k) =>
      standardise(covariates!.map((row) => row[k]))
    )
  ]
  const p = 1 + columns.length
  const X = new Float64Array(n * p)
  for (let i = 0; i < n; i++) X[i * p] = 1
  for (let j = 1; j < p; j++) {
    const column = columns[j - 1]
    if (column === null) return null
    for (let i = 0; i < n; i++) X[i * p + j] = column.z[i]
  }
  return { X, n, p, burdenScale: columns[0]!.sd }
}
