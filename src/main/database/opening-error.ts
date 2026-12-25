import { AppError } from '../ipc/errors'
import { DatabaseError, WrongPasswordError } from './errors'
import { isNotADatabaseError } from './sqlite-error'

/** What the user is told when a database cannot be opened or brought up to date. */
export function openingError(
  cause: unknown,
  { dbPath, encryptionKey }: { dbPath: string; encryptionKey?: string }
): Error {
  // A migration that stops with a message for the user (no disk space) keeps it.
  if (cause instanceof AppError) return cause
  // A wrong key shows as this: SQLite cannot tell it from a file that is something else.
  if (encryptionKey !== undefined && encryptionKey !== '' && isNotADatabaseError(cause)) {
    return new WrongPasswordError()
  }
  return new DatabaseError(
    `Failed to initialize database at ${dbPath}`,
    cause instanceof Error ? cause : undefined
  )
}
