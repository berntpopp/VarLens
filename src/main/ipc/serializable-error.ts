import { SerializableError, ErrorCode } from '../../shared/types/errors'
import {
  DatabaseError,
  DatabaseSwitchedError,
  NotFoundError,
  StoredValueChangedError,
  UniqueConstraintError,
  WrongPasswordError
} from '../database/errors'
import { isCannotOpenError } from '../database/sqlite-error'
import { DATABASE_CONFIG } from '../../shared/config'
import { AppError, InvalidParametersError } from './errors'
import { importInputError } from './import-input-error'
import { postgresInputError } from './postgres-input-error'
import { uniqueViolationFromDriverError } from './unique-violation'
import { ColumnFilterValueError } from '../../shared/filters/column-filter-validation'
import { PanelFilterError } from '../../shared/filters/panel-intervals'

function capitalize(value: string): string {
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1)
}

/**
 * A file or payload that is not valid JSON: `SyntaxError` from `JSON.parse`,
 * or the plain `Error` the stream-json tokenizer throws. Matched exactly, as
 * "parse" also occurs in messages that have nothing to do with a file.
 */
function isParseError(error: unknown): error is Error {
  if (error instanceof SyntaxError) return true
  return error instanceof Error && /^Parser (cannot parse input|has expected)\b/.test(error.message)
}

function conflict(message: string, userMessage: string): SerializableError {
  return { code: ErrorCode.CONFLICT, message, userMessage }
}

/**
 * Convert any application error to the renderer-facing SerializableError shape.
 * Shared by Electron IPC and the web dispatcher so both runtimes classify
 * domain errors identically: a Postgres `23505`, a SQLite
 * `SQLITE_CONSTRAINT_UNIQUE` and a repository `UniqueConstraintError` all
 * become `CONFLICT` (HTTP 409 in web).
 */
export function toSerializableError(error: unknown): SerializableError {
  if (error instanceof AppError) {
    return { code: error.code, message: error.message, userMessage: error.userMessage }
  }

  // Filter requests the backend refuses to run. All carry a message written
  // for the user, so it is passed through instead of a generic fallback.
  if (error instanceof PanelFilterError) {
    return { code: ErrorCode.VALIDATION, message: error.message, userMessage: error.userMessage }
  }
  if (error instanceof ColumnFilterValueError) {
    return { code: ErrorCode.VALIDATION, message: error.message, userMessage: error.message }
  }

  if (error instanceof WrongPasswordError) {
    return {
      code: ErrorCode.WRONG_PASSWORD,
      message: error.message,
      userMessage: 'Incorrect password for encrypted database.'
    }
  }

  if (error instanceof NotFoundError) {
    return {
      code: ErrorCode.NOT_FOUND,
      message: error.message,
      userMessage: error.message,
      details: { cause: error.cause?.message }
    }
  }

  if (error instanceof StoredValueChangedError) {
    return {
      code: ErrorCode.STORED_VALUE_CHANGED,
      message: error.message,
      userMessage: error.message,
      details: { ...error.details }
    }
  }

  if (error instanceof UniqueConstraintError) {
    // Built from the message ("name 'X' already exists") rather than fields,
    // so the class rehydrated by worker-error-codec reads the same.
    return conflict(error.message, `${capitalize(error.message)}. Choose a different name.`)
  }

  const driverConflict =
    uniqueViolationFromDriverError(error) ??
    (error instanceof Error ? uniqueViolationFromDriverError(error.cause) : undefined)
  if (driverConflict !== undefined) {
    return conflict(driverConflict.message, driverConflict.userMessage)
  }

  const inputError =
    postgresInputError(error) ??
    (error instanceof Error ? postgresInputError(error.cause) : undefined)
  if (inputError !== undefined) return inputError

  if (error instanceof DatabaseSwitchedError) {
    return {
      code: ErrorCode.CONFLICT,
      message: error.message,
      userMessage: DATABASE_CONFIG.MESSAGES.SWITCHED
    }
  }

  if (isCannotOpenError(error) || (error instanceof Error && isCannotOpenError(error.cause))) {
    const { message } = error as Error
    return {
      code: ErrorCode.DB_ERROR,
      message,
      userMessage: DATABASE_CONFIG.MESSAGES.FILE_NOT_OPENED
    }
  }

  if (error instanceof DatabaseError) {
    return {
      code: ErrorCode.DB_ERROR,
      message: error.message,
      userMessage: 'A database error occurred. Please try again.',
      details: { cause: error.cause?.message }
    }
  }

  if (error instanceof Error && error.name === 'AbortError') {
    return {
      code: ErrorCode.CANCELLED,
      message: 'Operation cancelled',
      userMessage: 'The operation was cancelled.'
    }
  }

  if (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  ) {
    return {
      code: ErrorCode.FILE_NOT_FOUND,
      // The driver's message holds the full path: wrapHandler and the web server log it.
      message: 'file not found',
      userMessage: 'File not found. Please check the path and try again.'
    }
  }

  if (error instanceof InvalidParametersError) {
    return {
      code: ErrorCode.INVALID_PARAMETERS,
      message: error.message,
      userMessage: error.userMessage
    }
  }

  const fileError = importInputError(error)
  if (fileError !== undefined) return fileError

  if (isParseError(error)) {
    return {
      code: ErrorCode.PARSE_ERROR,
      message: error.message,
      userMessage: 'Failed to parse the file. Please check the file format.'
    }
  }

  return {
    code: ErrorCode.UNKNOWN,
    message: error instanceof Error ? error.message : String(error),
    userMessage: 'An unexpected error occurred. Please try again.'
  }
}
