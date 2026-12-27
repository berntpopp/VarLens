/**
 * Postgres errors that the request caused, not the server: a row that is gone
 * and values Postgres cannot store. The driver's own message names tables and
 * constraints, so it is not passed on.
 */
import { ErrorCode, type SerializableError } from '../../shared/types/errors'

/**
 * Always a missing row, never one still in use: every foreign key cascades or
 * is set to NULL on delete (tests/main/storage/postgres-foreign-keys.test.ts).
 */
const FOREIGN_KEY_VIOLATION = '23503'
/** character_not_in_repertoire, untranslatable_character: a NUL in text or JSON. */
const UNSTORABLE_TEXT = new Set(['22021', '22P05'])
/** program_limit_exceeded: a value too long for its index or for the full-text column. */
const VALUE_TOO_LONG = '54000'
/** invalid_text_representation, which is also raised for a wrong number or date. */
const INVALID_TEXT = '22P02'

/**
 * Our JSON is written by `JSON.stringify`, so Postgres only refuses it for half
 * a surrogate pair (`\ud800`) in the text. Its message is translated, the name
 * of the C function is not.
 */
function isUnstorableJson(code: unknown, routine: unknown): boolean {
  return code === INVALID_TEXT && typeof routine === 'string' && routine.startsWith('json_')
}

export function postgresInputError(error: unknown): SerializableError | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const { code, routine } = error as { code?: unknown; routine?: unknown }

  if (code === FOREIGN_KEY_VIOLATION) {
    return {
      code: ErrorCode.NOT_FOUND,
      message: 'a referenced row does not exist',
      userMessage: 'The item this change belongs to no longer exists. Reload and try again.'
    }
  }
  if (code === VALUE_TOO_LONG) {
    return {
      code: ErrorCode.INVALID_PARAMETERS,
      message: 'the input contains a value that is too long to be stored',
      userMessage: 'The input contains a value that is too long to be stored.'
    }
  }
  const isUnstorable = typeof code === 'string' && UNSTORABLE_TEXT.has(code)
  if (isUnstorable || isUnstorableJson(code, routine)) {
    return {
      code: ErrorCode.INVALID_PARAMETERS,
      message: 'the input contains a character that cannot be stored',
      userMessage: 'The input contains a character that cannot be stored. Remove it and try again.'
    }
  }
  return undefined
}
