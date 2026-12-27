import { DATABASE_CONFIG } from '../../shared/config'
import { ErrorCode } from '../../shared/types/errors'
import { AppError } from '../ipc/errors'
import { DatabaseError, WrongPasswordError } from './errors'
import { isCannotOpenError, isNotADatabaseError } from './sqlite-error'

/** SQLite reports a missing file, a missing right and a missing drive all alike. */
export class FileNotOpenedError extends AppError {
  constructor(cause?: unknown) {
    super(
      ErrorCode.DB_ERROR,
      'The database file could not be opened',
      DATABASE_CONFIG.MESSAGES.FILE_NOT_OPENED
    )
    this.cause = cause
  }
}

const isRefusedCreation = (error: unknown): boolean =>
  error instanceof Error &&
  /^(ENOENT|EACCES|EPERM|EROFS)$/.test(String((error as NodeJS.ErrnoException).code))

/** What the user is told when a database cannot be opened or brought up to date. */
export function openingError(
  cause: unknown,
  { dbPath, encryptionKey }: { dbPath: string; encryptionKey?: string }
): Error {
  // A migration that stops with a message for the user (no disk space) keeps it.
  if (cause instanceof AppError) return cause
  if (isCannotOpenError(cause) || isRefusedCreation(cause)) return new FileNotOpenedError(cause)
  // A wrong key shows as this: SQLite cannot tell it from a file that is something else.
  if (encryptionKey !== undefined && encryptionKey !== '' && isNotADatabaseError(cause)) {
    return new WrongPasswordError()
  }
  return new DatabaseError(
    `Failed to initialize database at ${dbPath}`,
    cause instanceof Error ? cause : undefined
  )
}
