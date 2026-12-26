import { UniqueConstraintError } from '../database/errors'
import { sanitizeLogMessage } from '../../shared/utils/sanitizers'
import { AppError } from './errors'

/**
 * What a log line may say about an error. A message written for the user names
 * the file, case or sample it is about, which often is the patient: only the
 * kind of the error is logged. Any other message is logged without its paths.
 */
export function errorForLog(error: unknown): string {
  if (error instanceof AppError) return `${error.name} (${error.code})`
  if (error instanceof UniqueConstraintError) return error.name
  return sanitizeLogMessage(error instanceof Error ? error.message : String(error))
}

/** {@link errorForLog} with the stack, less its first lines: they repeat the message. */
export function errorStackForLog(error: unknown): string {
  if (!(error instanceof Error)) return errorForLog(error)
  const start = error.stack?.search(/\n\s+at /) ?? -1
  const frames = start === -1 ? '' : sanitizeLogMessage(error.stack!.slice(start))
  return `${error.name}: ${errorForLog(error)}${frames}`
}
