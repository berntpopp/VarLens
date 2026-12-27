/**
 * What the user can have read of a value that others change too. A change of
 * another user that a live update showed just before a click was not read: the
 * click is a decision about what stood there before. The user's own changes
 * count as read at once.
 */
import { watch } from 'vue'
import { READ_PAUSE_MS } from './useReadPause'

export interface ReadValue<T> {
  /** The value is shown from now on. The first one counts as read. */
  show: (value: T) => void
  /** The user's own change, stored now: applied to all that was shown before. */
  own: (change: (value: T) => T) => void
  /** The newest value that was shown for long enough; undefined before the first one. */
  read: () => T | undefined
  /** Another record is shown, or this one anew. */
  forget: () => void
}

export function createReadValue<T>(): ReadValue<T> {
  /** Oldest first; all but the first may be too new. */
  let shown: Array<{ value: T; at: number }> = []
  const dropOutdated = (): void => {
    const now = performance.now()
    const readable = shown.filter(({ at }) => now - at >= READ_PAUSE_MS).length
    if (readable > 1) shown = shown.slice(readable - 1)
  }
  return {
    show: (value) => {
      dropOutdated()
      shown.push({ value, at: performance.now() })
    },
    own: (change) => {
      shown = shown.map(({ value, at }) => ({ value: change(value), at }))
    },
    read: () => {
      dropOutdated()
      return shown[0]?.value
    },
    forget: () => {
      shown = []
    }
  }
}

/**
 * Follows what a component shows; undefined while it is not loaded. `scope`:
 * the record or list it belongs to; what is shown of another one starts anew.
 */
export function useReadValue<T>(
  current: () => T | undefined,
  scope: () => unknown = () => null
): Pick<ReadValue<T>, 'own' | 'read'> {
  const { show, own, read, forget } = createReadValue<T>()
  watch(
    [scope, current] as const,
    ([of, value], [before]) => {
      if (of !== before) forget()
      if (value !== undefined) show(value)
    },
    { immediate: true, flush: 'sync' }
  )
  return { own, read }
}

type Row = { id: number }

/** The row of a list as the user has read it; as it is, when it is new there. */
export const asRead = <T extends Row>(rows: readonly T[] | undefined, row: T): T =>
  rows?.find(({ id }) => id === row.id) ?? row

/** A list that is empty until it is loaded. */
export const notEmpty = <T>(rows: T[]): T[] | undefined => (rows.length === 0 ? undefined : rows)

/** For `own`: the user stored these fields of one row. */
export const withRow =
  (id: number, fields: object) =>
  <T extends Row>(rows: T[]): T[] =>
    rows.map((row) => (row.id === id ? { ...row, ...fields } : row))
