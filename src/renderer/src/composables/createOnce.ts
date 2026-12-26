/**
 * For a form that creates a record. A create that was not answered may have stored it
 * all the same, so the next one looks for it first and goes on with it. No record says
 * who created it: it is taken for the form's own when it was not there before and is
 * still as empty as a create leaves it.
 *
 * Only for panels, gene lists, families and case comments. A second preset, tag or
 * metric of the same name is refused by the database, and the first is complete.
 */
import { trackSave } from '../stores/saves-under-way'
import { isIpcError } from '../../../shared/types/errors'

export function createOnce<T extends { id: number }>(
  list: () => Promise<T[]>
): <R extends { id: number }>(
  /** Is this record what `send` creates? */
  isSame: (record: T) => boolean | Promise<boolean>,
  send: () => Promise<R>
) => Promise<{ record: T | R; isFound: boolean }> {
  /** The records before the first create that was not answered. */
  let before: ReadonlySet<number> | null = null

  const create: ReturnType<typeof createOnce<T>> = async (isSame, send) => {
    const records = await list()
    for (const record of records) {
      if (before?.has(record.id) !== false || !(await isSame(record))) continue
      before = null
      return { record, isFound: true }
    }
    try {
      const record = await send()
      before = null
      return { record, isFound: false }
    } catch (error) {
      // Refused: nothing is stored. A lost connection or a timeout tells nothing.
      if (!isIpcError(error)) before ??= new Set(records.map(({ id }) => id))
      throw error
    }
  }
  return (isSame, send) => trackSave(create(isSame, send))
}
