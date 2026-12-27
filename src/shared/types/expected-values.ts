/**
 * Optional guard of a save: per field, the values the user has seen.
 *
 * The storage layer compares and writes in one step. When another value is
 * stored than one of these it writes nothing and answers
 * `ErrorCode.STORED_VALUE_CHANGED` (HTTP 409) with what is stored now. A field
 * that already holds the new value is no conflict: a save may be repeated after
 * its answer was lost. Without this argument a save replaces whatever is stored.
 */
import { ErrorCode, isIpcError } from './errors'

/** More versions of one field than anybody has seen; a save with more is refused. */
export const MAX_SEEN_VALUES = 50

/** Values by field; more than one where the user has seen the value change. */
export type ExpectedValues = Record<string, readonly unknown[] | undefined>

/** The same for each variant of a bulk change, by variant id. */
export type ExpectedValuesByVariant = Record<string, ExpectedValues>

/** The `details` of a refused save. */
export interface StoredValueConflict {
  /** The compared fields as they are stored now; null: the record is gone. By variant id for a bulk change. */
  stored: Record<string, unknown> | null
  /** The fields (bulk: the variant ids) that differ from what was expected. */
  changed: string[]
}

/** What a refused save says is stored; null for any other error. */
export function storedValueConflict(error: unknown): StoredValueConflict | null {
  if (!isIpcError(error) || error.code !== ErrorCode.STORED_VALUE_CHANGED) return null
  return error.details as unknown as StoredValueConflict
}
