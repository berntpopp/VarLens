/**
 * Saves of shared records carry what the user has seen. The database refuses
 * them, and writes nothing, when something else is stored by then; the user
 * then reads one of these messages and is shown what is stored now.
 */
import {
  storedValueConflict,
  type StoredValueConflict
} from '../../../shared/types/expected-values'
import { unwrapIpcResult, type IpcResult } from '../../../shared/types/errors'
import { NotSentError } from './annotation-messages'

export const notSaved = (what: string): string =>
  `The stored ${what} changed meanwhile, so yours was not saved.`

export const deletedMeanwhile = (what: string): string =>
  `This ${what} was deleted meanwhile and can no longer be saved.`

export const notDeleted = (what: string): string =>
  `The ${what} was changed meanwhile, so it was not deleted. Check it and delete it again.`

/** The answer of a save; a refused one shows what is stored and rejects with `message`. */
export async function unwrapSaved<T>(
  answer: IpcResult<T>,
  message: string | ((conflict: StoredValueConflict) => string),
  showStored: (conflict: StoredValueConflict) => unknown
): Promise<T> {
  try {
    return unwrapIpcResult(answer)
  } catch (error) {
    const conflict = storedValueConflict(error)
    if (conflict === null) throw error
    await showStored(conflict)
    throw new NotSentError(typeof message === 'string' ? message : message(conflict))
  }
}

export const unwrapDeleted = <T>(
  answer: IpcResult<T>,
  what: string,
  showStored: () => unknown
): Promise<T> => unwrapSaved(answer, notDeleted(what), showStored)
