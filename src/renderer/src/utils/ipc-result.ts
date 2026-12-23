import { unwrapIpcResult } from '../../../shared/types/errors'
import type { IpcResult } from '../../../shared/types/errors'
import { DATABASE_CONFIG } from '../../../shared/config/database.config'
import { formatErrorMessage } from '../../../shared/errors/format-error-message'

export function expectIpcResult<T>(result: IpcResult<T>): T {
  return unwrapIpcResult(result)
}

/**
 * Human-readable text for anything a renderer `catch` receives: an `Error`,
 * a `SerializableError` thrown by `unwrapIpcResult`, a string, or an opaque
 * object. Always returns a string and never `[object Object]` (parity spec
 * §4.4); prefer it over `String(err)` in UI error paths.
 */
export function formatError(error: unknown, fallback = 'An unexpected error occurred.'): string {
  const message = formatErrorMessage(error, fallback)
  return message === '[object Object]' || message.trim() === '' ? fallback : message
}

/**
 * The views that sent this call are gone, as another database is shown now
 * (src/preload/database-switch-gate.ts). Whoever goes on after an error must stop at
 * this one: ids mean other cases there. Known by its text; no other field of an error
 * gets out of the preload.
 */
export const isFromOtherDatabase = (error: unknown): boolean =>
  formatError(error).includes(DATABASE_CONFIG.MESSAGES.OTHER_SHOWN)

/** The web client gave a request up; whether it was carried out is not known. */
export const isNotAnswered = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'TimeoutError'

/** `what` failed, e.g. "The panel was not saved"; left out when that is not known. */
export function describeFailure(what: string, error: unknown): string {
  return isNotAnswered(error) ? formatError(error) : `${what}: ${formatError(error)}`
}
