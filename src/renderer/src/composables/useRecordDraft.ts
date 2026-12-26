/**
 * A record that is edited in a dialog and saved as a whole: a gene panel, a
 * gene list, a family or a shortlist ranking. The rule is that of a comment
 * (`useCommentDraft`): the stored record may change meanwhile (another tab or
 * user). An untouched editor then follows it. A changed one keeps what was
 * entered, and replaces only a stored record the user has seen.
 */
import { computed, shallowRef } from 'vue'
import type { CaseChangeEvent } from '../../../shared/types/case-events'
import { storedValueConflict, type ExpectedValues } from '../../../shared/types/expected-values'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { NotSentError } from './annotation-messages'
import { createReadValue } from './read-values'
import { deletedMeanwhile, notSaved } from './refused-saves'
import { expectedOf } from './useCommentDraft'
import { isOneOf, useCaseChanges } from './useCaseEvents'

export function useRecordDraft<T>(options: {
  /** "gene panel", ... */
  what: string
  kind: CaseChangeEvent['kind']
  /** Null: nothing that is stored is being edited. */
  id: () => number | null
  /** Null when the record was deleted. */
  read: (id: number) => Promise<T | null>
  /** Everything that a save replaces. */
  textOf: (record: T) => string
  /** The same by stored field, for the database to compare. */
  valuesOf: (record: T) => Record<string, unknown>
  /** In words, where the text is not made for reading. */
  shown?: (record: T) => string
  /** Puts the record into the editor. */
  fill: (record: T) => unknown
  /** The text of the record that a save would store now. */
  mine: () => string
  /** What the editor holds: whether it changed since it was filled. */
  entered: () => string
}) {
  const { what, id, read, textOf, shown = textOf } = options
  const stored = shallowRef<T | null>(null)
  /** The records the user has seen, by their text. */
  const seen = shallowRef<ReadonlyMap<string, T>>(new Map())
  /** The stored record, as the user can have read it. */
  const shownRecord = createReadValue<T>()
  const deletedId = shallowRef<number | null>(null)
  const isDeleted = computed(() => deletedId.value !== null && deletedId.value === id())
  let filledWith = ''
  /** One after the other: filling an editor can take a while. */
  let last: Promise<unknown> = Promise.resolve()

  const isSeen = (record: T): boolean => seen.value.has(textOf(record))
  /** Stored as entered, for example by a save whose answer was lost: nothing to decide. */
  const isMine = (record: T): boolean => textOf(record) === options.mine()

  function setStored(record: T): void {
    stored.value = record
    shownRecord.show(record)
  }

  async function fill(record: T): Promise<void> {
    setStored(record)
    seen.value = new Map([[textOf(record), record]])
    await options.fill(record)
    filledWith = options.entered()
  }

  /** Resolves when the editor is filled. */
  function open(record: T): Promise<void> {
    deletedId.value = null
    shownRecord.forget()
    const filled = fill(record)
    last = filled.catch(() => undefined)
    return filled
  }

  async function follow(): Promise<void> {
    const opened = id()
    if (opened === null || stored.value === null) return
    const record = await read(opened)
    if (id() !== opened) return
    if (record === null) deletedId.value = opened
    else if (!isSeen(record) && options.entered() === filledWith) await fill(record)
    else setStored(record)
  }

  useCaseChanges((changes) => {
    const isAffected = changes.some(
      (change) => isOneOf(change, options.kind) && (change.id === undefined || change.id === id())
    )
    if (!isAffected) return
    last = last.then(follow).catch((error: unknown) => {
      logService.warn(`The ${what} could not be read again: ${formatError(error)}`, 'record-draft')
    })
  })

  /**
   * Runs a save, or a delete, that the database refuses when it would replace a
   * record other than these. The stored one is then read, for the notice.
   */
  async function send<R>(
    known: Iterable<T>,
    run: (expected: ExpectedValues) => Promise<R>,
    message: string
  ): Promise<R> {
    const opened = id()
    const records = expectedOf(known).map(options.valuesOf)
    const expected = Object.fromEntries(
      Object.keys(records[0] ?? {}).map((field) => [field, records.map((r) => r[field])])
    )
    try {
      return await run(expected)
    } catch (error) {
      if (storedValueConflict(error) === null) throw error
      if (opened !== null) {
        const record = await read(opened)
        if (record === null) {
          deletedId.value = opened
          throw new NotSentError(deletedMeanwhile(what))
        }
        if (id() === opened) setStored(record)
      }
      throw new NotSentError(message)
    }
  }

  /** The records a deletion may hit: not one that somebody else stored just before the click. */
  function deletable(): T[] {
    const shown = shownRecord.read()
    const now = stored.value
    if (shown === undefined || now === null) return [...seen.value.values()]
    const unread = textOf(shown) === textOf(now) ? null : textOf(now)
    return [...seen.value.values(), shown].filter((record) => textOf(record) !== unread)
  }

  const conflict = computed(() =>
    id() === null || stored.value === null || isSeen(stored.value) || isMine(stored.value)
      ? null
      : shown(stored.value)
  )

  return {
    /** As last read; what a save replaces. */
    stored,
    read,
    open,
    /** The stored record that is not the one the user started from, in words. */
    conflict,
    /** Somebody else deleted it: nothing can be saved here any more. */
    isDeleted,
    /** A save would be refused: only the buttons of the notice work. */
    isBlocked: computed(() => isDeleted.value || conflict.value !== null),
    save: <R>(run: (expected: ExpectedValues) => Promise<R>): Promise<R> =>
      send(seen.value.values(), run, notSaved(what)),
    /** The notice shows what is stored now, so deleting that is a decision too. */
    remove: <R>(run: (expected: ExpectedValues) => Promise<R>, message: string): Promise<R> =>
      send(deletable(), run, message),
    /** The user has seen this record, or saved it. */
    markSeen: (record: T | null = stored.value): void => {
      if (record === null) return
      stored.value = record
      shownRecord.own(() => record)
      seen.value = new Map([...seen.value, [textOf(record), record]])
    },
    /** The editor was closed. */
    forget: (): void => {
      stored.value = null
    },
    keepStored: (): void => {
      if (stored.value !== null) void open(stored.value)
    }
  }
}
