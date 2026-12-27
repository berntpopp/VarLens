/**
 * Which calls count as one operation in `varlens_operation_events_total`, and
 * whether an answer counts as a success. The dispatcher counts a call when it
 * is answered; an accepted run is counted when it ends (accept-run.ts).
 */
import type { AppMetrics, OperationMetricName } from './metrics'

/**
 * Deliberately an explicit allowlist rather than an `import:` /
 * `batch-import:` prefix match: progress polls, cancels, previews and file
 * pickers share those prefixes, so a prefix match turns the import counter
 * into a request counter with no relation to how many imports actually ran.
 */
export const OPERATION_METRIC_KEYS: Record<string, OperationMetricName> = {
  'import:start': 'import',
  'import:startMultiFile': 'import',
  'batch-import:start': 'batch-import'
}

export function recordOperationMetrics(params: {
  metrics: AppMetrics | undefined
  key: string
  statusCode: number
  result: unknown
}): void {
  const operation = OPERATION_METRIC_KEYS[params.key]
  if (operation === undefined) return
  const failed = params.statusCode >= 400 || resultLooksLikeFailure(params.result)
  params.metrics?.recordOperationEvent({
    operation,
    result: failed ? 'error' : 'success',
    failureClass: failed ? failureClassForResult(params.result, params.statusCode) : undefined
  })
}

/**
 * A non-empty `errors[]` is not considered a failure when some variants were imported:
 * import results carry per-row warnings there, so a partial import that skipped a few
 * malformed rows still succeeded as an operation. However, if variantCount is 0 or
 * missing, a non-empty `errors[]` indicates a total failure.
 */
function resultLooksLikeFailure(result: unknown): boolean {
  if (result === null || typeof result !== 'object') return false
  const body = result as Record<string, unknown>
  if (typeof body.error === 'string' && body.error.trim() !== '') return true
  if (typeof body.code === 'string' && body.code.trim() !== '') return true
  // A batch of which nothing was imported.
  if (typeof body.failed === 'number' && body.failed > 0 && body.succeeded === 0) return true
  if (
    Array.isArray(body.errors) &&
    body.errors.length > 0 &&
    (typeof body.variantCount !== 'number' || body.variantCount === 0)
  ) {
    return true
  }
  return false
}

function failureClassForResult(result: unknown, statusCode: number): string {
  if (result !== null && typeof result === 'object') {
    const body = result as Record<string, unknown>
    const raw =
      typeof body.error === 'string'
        ? body.error
        : typeof body.code === 'string'
          ? body.code
          : undefined
    const mapped = mapKnownFailureClass(raw)
    if (mapped !== undefined) return mapped
  }
  if (statusCode === 400) return 'validation'
  if (statusCode === 401) return 'unauthenticated'
  if (statusCode === 403) return 'forbidden'
  if (statusCode === 404) return 'not-found'
  if (statusCode >= 500) return 'server-error'
  return 'unknown'
}

function mapKnownFailureClass(raw: string | undefined): string | undefined {
  switch (raw) {
    case 'FORBIDDEN_ORIGIN':
      return 'forbidden-origin'
    case 'NOT_FOUND':
      return 'not-found'
    case 'UNAUTHENTICATED':
      return 'unauthenticated'
    case 'UNKNOWN':
      return 'server-error'
    case 'upload-not-found':
      return 'upload-not-found'
    default:
      return undefined
  }
}
