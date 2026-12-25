/**
 * Custom error classes for database operations
 *
 * These errors provide typed error handling for database operations.
 * Each class uses Object.setPrototypeOf for proper instanceof checks.
 */

import type { StoredValueConflict } from '../../shared/types/expected-values'

/**
 * Base error class for all database errors
 */
export class DatabaseError extends Error {
  /**
   * Create a DatabaseError
   * @param message - Error message
   * @param cause - Optional wrapped error
   */
  constructor(
    message: string,
    public readonly cause?: Error
  ) {
    super(message)
    this.name = 'DatabaseError'
    Object.setPrototypeOf(this, DatabaseError.prototype)
  }
}

/**
 * Error thrown when a requested resource is not found
 */
export class NotFoundError extends DatabaseError {
  /**
   * Create a NotFoundError
   * @param resource - Type of resource (e.g., "Case", "Variant")
   * @param id - ID of the missing resource
   */
  constructor(resource: string, id: number | string) {
    super(`${resource} with id ${id} not found`)
    this.name = 'NotFoundError'
    Object.setPrototypeOf(this, NotFoundError.prototype)
  }
}

/**
 * Error thrown when a unique constraint is violated
 */
export class UniqueConstraintError extends DatabaseError {
  /**
   * Create a UniqueConstraintError
   * @param field - Name of the field with the constraint
   * @param value - Value that violated the constraint
   */
  constructor(field: string, value: string) {
    super(`${field} '${value}' already exists`)
    this.name = 'UniqueConstraintError'
    Object.setPrototypeOf(this, UniqueConstraintError.prototype)
  }
}

/**
 * Error thrown when a transaction fails
 */
export class TransactionError extends DatabaseError {
  /**
   * Create a TransactionError
   * @param message - Error message describing the transaction failure
   * @param cause - Optional wrapped error
   */
  constructor(message: string, cause?: Error) {
    super(message, cause)
    this.name = 'TransactionError'
    Object.setPrototypeOf(this, TransactionError.prototype)
  }
}

/**
 * Error thrown when wrong password is provided for encrypted database
 */
export class WrongPasswordError extends DatabaseError {
  /**
   * Create a WrongPasswordError
   */
  constructor() {
    super('Wrong password or database is not encrypted')
    this.name = 'WrongPasswordError'
    Object.setPrototypeOf(this, WrongPasswordError.prototype)
  }
}

/** Another value is stored than the caller expected: nothing was written. */
export class StoredValueChangedError extends DatabaseError {
  constructor(public readonly details: StoredValueConflict) {
    super(
      details.stored === null
        ? 'Not saved: somebody else has deleted this.'
        : `Not saved: somebody else has changed this (${details.changed.join(', ')}).`
    )
    this.name = 'StoredValueChangedError'
    Object.setPrototypeOf(this, StoredValueChangedError.prototype)
  }
}

/** The database a call was made for was closed, or replaced by another one, before it was done. */
export class DatabaseSwitchedError extends DatabaseError {
  constructor() {
    super('The database this call was made for is not open any more')
    this.name = 'DatabaseSwitchedError'
    Object.setPrototypeOf(this, DatabaseSwitchedError.prototype)
  }
}

/** The user stopped waiting for the opening of a database: it must not replace the open one. */
export class DatabaseSwitchCancelledError extends DatabaseError {
  constructor() {
    super('Opening the database was cancelled')
    this.name = 'DatabaseSwitchCancelledError'
    Object.setPrototypeOf(this, DatabaseSwitchCancelledError.prototype)
  }
}

/**
 * Error thrown for general encryption failures
 */
export class EncryptionError extends DatabaseError {
  /**
   * Create an EncryptionError
   * @param message - Error message describing the encryption failure
   * @param cause - Optional wrapped error
   */
  constructor(message: string, cause?: Error) {
    super(message, cause)
    this.name = 'EncryptionError'
    Object.setPrototypeOf(this, EncryptionError.prototype)
  }
}
