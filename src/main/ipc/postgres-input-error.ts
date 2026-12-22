/**
 * Postgres errors that the request caused, not the server: a row that is gone
 * (or still in use) and text Postgres cannot store. The driver's own message
 * names tables and constraints, so it is not passed on.
 */
import { ErrorCode, type SerializableError } from '../../shared/types/errors'

const FOREIGN_KEY_VIOLATION = '23503'
/** character_not_in_repertoire, untranslatable_character: a NUL in text or JSON. */
const UNSTORABLE_TEXT = new Set(['22021', '22P05'])

export function postgresInputError(error: unknown): SerializableError | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const { code, detail } = error as { code?: unknown; detail?: unknown }

  if (code === FOREIGN_KEY_VIOLATION) {
    return typeof detail === 'string' && detail.includes('still referenced')
      ? {
          code: ErrorCode.CONFLICT,
          message: 'the row is still referenced',
          userMessage: 'This item is still in use and cannot be removed.'
        }
      : {
          code: ErrorCode.NOT_FOUND,
          message: 'a referenced row does not exist',
          userMessage: 'The item this change belongs to no longer exists. Reload and try again.'
        }
  }
  if (typeof code === 'string' && UNSTORABLE_TEXT.has(code)) {
    return {
      code: ErrorCode.INVALID_PARAMETERS,
      message: 'the input contains a character that cannot be stored',
      userMessage: 'The input contains a character that cannot be stored. Remove it and try again.'
    }
  }
  return undefined
}
