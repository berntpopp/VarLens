/**
 * Saves of the user that are not over. Many read first what is stored, so from the calls
 * alone nobody can tell a save that has not reached its write from the loading of a view:
 * each function that reads and then writes reports itself here.
 */
const underWay = new Set<Promise<unknown>>()

export function trackSave<T>(save: Promise<T>): Promise<T> {
  underWay.add(save)
  const isOver = (): void => void underWay.delete(save)
  save.then(isOver, isOver)
  return save
}

export const isSaving = (): boolean => underWay.size > 0

/** Another database is shown: what was not over by then was given up. */
export const forgetSaves = (): void => underWay.clear()
