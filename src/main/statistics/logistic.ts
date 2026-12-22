import { jStat } from 'jstat'

import { buildDesign, type Design } from './design'

export interface LogisticResult {
  beta: number
  se: number
  /** Wald test for `logisticRegression`, penalised likelihood-ratio test for the Firth fit. */
  p_value: number
  /** Wald interval of `beta`. */
  ci_lower: number
  ci_upper: number
  converged: boolean
  /** Largest standard error on the standardised scale (design.ts); large under separation. */
  bse_max: number
}

const NOT_FITTED: LogisticResult = {
  beta: 0,
  se: Infinity,
  p_value: 1,
  ci_lower: -Infinity,
  ci_upper: Infinity,
  converged: false,
  bse_max: Infinity
}

/** Column of the burden in the design matrix. */
const BURDEN = 1
/** Converged when no coefficient moves by more than this, relative to 1 + the largest. */
const TOLERANCE = 1e-8

/** The model at one coefficient vector. */
interface ModelState {
  beta: Float64Array
  /** Fitted probabilities. */
  mu: Float64Array
  /** mu * (1 - mu). */
  weights: Float64Array
  /** Inverse of the Fisher information X'WX, row-major p x p. */
  covariance: Float64Array
  /** Log-likelihood + 0.5 * log|X'WX|. */
  penalizedLogLik: number
}

/** Null when the information matrix is not positive definite at `beta`. */
function evaluateModel(design: Design, y: number[], beta: Float64Array): ModelState | null {
  const { X, n, p } = design
  const mu = new Float64Array(n)
  const weights = new Float64Array(n)
  const information = new Float64Array(p * p)
  let logLik = 0
  for (let i = 0; i < n; i++) {
    const row = i * p
    let eta = 0
    for (let j = 0; j < p; j++) eta += X[row + j] * beta[j]
    // Tail terms from exp(-|eta|): neither 1 - mu nor log(mu) loses digits.
    const small = Math.exp(-Math.abs(eta))
    mu[i] = eta >= 0 ? 1 / (1 + small) : small / (1 + small)
    weights[i] = small / (1 + small) ** 2
    logLik += y[i] * eta - Math.max(eta, 0) - Math.log1p(small)
    for (let j = 0; j < p; j++) {
      const wx = weights[i] * X[row + j]
      for (let k = 0; k <= j; k++) information[j * p + k] += wx * X[row + k]
    }
  }
  const inverted = invertPositiveDefinite(information, p)
  if (inverted === null) return null
  const penalizedLogLik = logLik + 0.5 * inverted.logDet
  return { beta, mu, weights, covariance: inverted.inverse, penalizedLogLik }
}

function estimate(design: Design, state: ModelState, converged: boolean): LogisticResult {
  const { p, burdenScale } = design
  let bse_max = 0
  for (let j = 0; j < p; j++) bse_max = Math.max(bse_max, Math.sqrt(state.covariance[j * p + j]))
  const beta = state.beta[BURDEN] / burdenScale
  const se = Math.sqrt(state.covariance[BURDEN * p + BURDEN]) / burdenScale
  return {
    beta,
    se,
    p_value: twoSidedNormalP(beta / se),
    ci_lower: beta - 1.96 * se,
    ci_upper: beta + 1.96 * se,
    converged,
    bse_max
  }
}

/**
 * Standard logistic regression via IRLS.
 * Returns the coefficient for the first predictor (burden) with its Wald test.
 */
export function logisticRegression(
  burden: number[],
  y: number[],
  covariates?: number[][]
): LogisticResult {
  const design = buildDesign(burden, covariates)
  if (design === null) return NOT_FITTED
  const { X, n, p } = design
  const maxIter = 25

  let state = evaluateModel(design, y, new Float64Array(p))
  for (let iter = 0; state !== null && iter < maxIter; iter++) {
    const score = new Float64Array(p)
    for (let i = 0; i < n; i++) {
      const residual = y[i] - state.mu[i]
      for (let j = 0; j < p; j++) score[j] += X[i * p + j] * residual
    }
    const step = multiply(state.covariance, score, p)
    const next = state.beta.map((value, j) => value + step[j])
    state = evaluateModel(design, y, next)
    if (state !== null && maxAbs(step) < TOLERANCE) return estimate(design, state, true)
  }
  return state === null ? NOT_FITTED : estimate(design, state, false)
}

/**
 * Maximise the Firth penalised likelihood over the coefficients `free`; the others stay 0.
 * The penalty is always that of the full model, so fits with and without the burden are
 * comparable (Heinze & Schemper 2002; R logistf). Null when it does not converge.
 */
function fitFirth(design: Design, y: number[], free: number[]): ModelState | null {
  const { X, n, p } = design
  const maxIter = 100
  const maxHalvings = 25

  let state = evaluateModel(design, y, new Float64Array(p))
  if (state === null) return null
  let maxStep = 5.0
  for (let iter = 0; iter < maxIter; iter++) {
    const { mu, weights, covariance } = state
    // Modified score X'(y - mu + h * (0.5 - mu)), h = hat matrix diagonal of the full model.
    const score = new Float64Array(p)
    const curvature = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const row = i * p
      let h = 0
      for (let j = 0; j < p; j++) {
        for (let k = 0; k < p; k++) h += X[row + j] * covariance[j * p + k] * X[row + k]
      }
      h *= weights[i]
      const residual = y[i] - mu[i] + h * (0.5 - mu[i])
      for (const j of free) score[j] += X[row + j] * residual
      // Derivative of the residual with h held fixed. Without h the step is up to twice too
      // long for a gene with one carrier, and the iteration swings around the solution.
      curvature[i] = weights[i] * (1 + h)
    }

    const step = freeStep(design, curvature, score, free)
    if (step === null) return null
    const largest = maxAbs(step)
    if (largest < TOLERANCE * (1 + maxAbs(state.beta))) return state

    // Step halving keeps the penalised likelihood from falling (as logistf does).
    let scale = Math.min(1, maxStep / largest)
    let accepted: ModelState | null = null
    for (let halving = 0; halving < maxHalvings && accepted === null; halving++, scale /= 2) {
      const factor = scale
      const tried = evaluateModel(
        design,
        y,
        state.beta.map((value, j) => value + factor * step[j])
      )
      if (tried !== null && tried.penalizedLogLik >= state.penalizedLogLik - 1e-10) accepted = tried
    }
    if (accepted === null) return null
    const gain = accepted.penalizedLogLik - state.penalizedLogLik
    state = accepted
    // Rounding can stall the steps just above the tolerance; the likelihood is final by then.
    if (gain < 1e-10 && largest < 1e-3 * (1 + maxAbs(state.beta))) return state
    // Very uneven burdens can put the maximum hundreds of steps away.
    if (largest > maxStep) maxStep *= 2
  }
  return null
}

/** Newton step for the free coefficients: inverse of their block of X' diag(curvature) X. */
function freeStep(
  { X, n, p }: Design,
  curvature: Float64Array,
  score: Float64Array,
  free: number[]
): Float64Array | null {
  const m = free.length
  const block = new Float64Array(m * m)
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < m; a++) {
      const wx = curvature[i] * X[i * p + free[a]]
      for (let b = 0; b <= a; b++) block[a * m + b] += wx * X[i * p + free[b]]
    }
  }
  const inverted = invertPositiveDefinite(block, m)
  if (inverted === null) return null
  const freeSteps = multiply(
    inverted.inverse,
    Float64Array.from(free, (j) => score[j]),
    m
  )
  const step = new Float64Array(p)
  free.forEach((j, a) => (step[j] = freeSteps[a]))
  return step
}

/**
 * Firth penalised logistic regression: finite estimates under separation and less small-sample
 * bias. The p-value is the penalised likelihood-ratio test of beta = 0. The Wald test is not
 * used here: under separation the SE grows with beta, which hides the strongest effects.
 */
export function firthLogisticRegression(
  burden: number[],
  y: number[],
  covariates?: number[][]
): LogisticResult {
  const design = buildDesign(burden, covariates)
  if (design === null) return NOT_FITTED
  const all = Array.from({ length: design.p }, (_, j) => j)
  const full = fitFirth(design, y, all)
  if (full === null) return NOT_FITTED
  const withoutBurden = fitFirth(
    design,
    y,
    all.filter((j) => j !== BURDEN)
  )
  if (withoutBurden === null) return NOT_FITTED

  const ratio = Math.max(0, 2 * (full.penalizedLogLik - withoutBurden.penalizedLogLik))
  // Chi-square with one degree of freedom: the two-sided normal tail at its square root.
  return { ...estimate(design, full, true), p_value: twoSidedNormalP(Math.sqrt(ratio)) }
}

function maxAbs(values: Float64Array): number {
  let largest = 0
  for (const value of values) {
    if (Number.isNaN(value)) return NaN
    largest = Math.max(largest, Math.abs(value))
  }
  return largest
}

/** Row-major p x p matrix times vector. */
function multiply(A: Float64Array, v: Float64Array, p: number): Float64Array {
  const result = new Float64Array(p)
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < p; j++) result[i] += A[i * p + j] * v[j]
  }
  return result
}

/**
 * Inverse and log-determinant of a symmetric positive-definite p x p matrix by Cholesky
 * decomposition. Reads the lower triangle. Null when the matrix is singular or not finite.
 */
function invertPositiveDefinite(
  A: Float64Array,
  p: number
): { inverse: Float64Array; logDet: number } | null {
  const L = new Float64Array(p * p)
  let logDet = 0
  for (let j = 0; j < p; j++) {
    let pivot = A[j * p + j]
    for (let k = 0; k < j; k++) pivot -= L[j * p + k] ** 2
    if (!(pivot > 1e-14 * A[j * p + j]) || pivot === Infinity) return null
    L[j * p + j] = Math.sqrt(pivot)
    logDet += Math.log(pivot)
    for (let i = j + 1; i < p; i++) {
      let sum = A[i * p + j]
      for (let k = 0; k < j; k++) sum -= L[i * p + k] * L[j * p + k]
      L[i * p + j] = sum / L[j * p + j]
    }
  }
  const inverse = new Float64Array(p * p)
  for (let column = 0; column < p; column++) {
    // Solve L L' x = unit vector: forward, then backward substitution.
    const x = new Float64Array(p)
    for (let i = 0; i < p; i++) {
      let sum = i === column ? 1 : 0
      for (let k = 0; k < i; k++) sum -= L[i * p + k] * x[k]
      x[i] = sum / L[i * p + i]
    }
    for (let i = p - 1; i >= 0; i--) {
      let sum = x[i]
      for (let k = i + 1; k < p; k++) sum -= L[k * p + i] * x[k]
      x[i] = sum / L[i * p + i]
    }
    for (let i = 0; i < p; i++) inverse[i * p + column] = x[i]
  }
  return { inverse, logDet }
}

/**
 * Two-sided normal p-value 2*Q(|z|). `1 - cdf` cancels to 0 beyond |z| ~ 8.3, so the
 * upper tail uses Laplace's continued fraction for the Mills ratio (relative error ~1e-15).
 */
export function twoSidedNormalP(z: number): number {
  const x = Math.abs(z)
  if (Number.isNaN(x)) return NaN
  if (x < 3) return 2 * (1 - jStat.normal.cdf(x, 0, 1))
  let t = x
  for (let k = 200; k >= 1; k--) t = x + k / t
  return (2 * Math.exp((-x * x) / 2)) / (Math.sqrt(2 * Math.PI) * t)
}
