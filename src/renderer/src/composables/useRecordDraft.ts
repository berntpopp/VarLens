/**
 * A record that is edited in a dialog and saved as a whole: a gene panel, a
 * gene list, a family or a shortlist ranking. The rule is that of a comment
 * (`useCommentDraft`): the stored record may change meanwhile (another tab or
 * user). An untouched editor then follows it. A changed one keeps what was
 * entered, and replaces only a stored record the user has seen.
 */
import { computed, shallowRef } from 'vue'
import type { CaseChangeEvent } from '../../../shared/types/case-events'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { NotSentError } from './annotation-messages'
import { isOneOf, useCaseChanges } from './useCaseEvents'

export function useRecordDraft<T>(options: {
  /** "gene panel", ... */
  what: string
  kind: CaseChangeEvent['kind']
  /** Null: nothing that is stored is being edited. */
  id: () => number | null
  /** Rejects when the record is gone. */
  read: (id: number) => Promise<T>
  /** Everything that a save replaces. */
  textOf: (record: T) => string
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
  const seen = shallowRef<ReadonlySet<string>>(new Set())
  let filledWith = ''
  /** One after the other: filling an editor can take a while. */
  let last: Promise<unknown> = Promise.resolve()

  const isSeen = (record: T): boolean => seen.value.has(textOf(record))
  /** Stored as entered, for example by a save whose answer was lost: nothing to decide. */
  const isMine = (record: T): boolean => textOf(record) === options.mine()

  async function fill(record: T): Promise<void> {
    stored.value = record
    seen.value = new Set([textOf(record)])
    await options.fill(record)
    filledWith = options.entered()
  }

  /** Resolves when the editor is filled. */
  function open(record: T): Promise<void> {
    const filled = fill(record)
    last = filled.catch(() => undefined)
    return filled
  }

  async function follow(): Promise<void> {
    const opened = id()
    if (opened === null || stored.value === null) return
    const record = await read(opened)
    if (id() !== opened) return
    if (!isSeen(record) && options.entered() === filledWith) await fill(record)
    else stored.value = record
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

  return {
    /** As last read; what a save replaces. */
    stored,
    read,
    open,
    /** The stored record that is not the one the user started from, in words. */
    conflict: computed(() =>
      id() === null || stored.value === null || isSeen(stored.value) || isMine(stored.value)
        ? null
        : shown(stored.value)
    ),
    /** Call before a save: calls it off when it would replace a record the user has not seen. */
    requireSeen: async (): Promise<void> => {
      const opened = id()
      if (opened === null) return
      // Before the read: an unchanged editor may follow a newer record meanwhile, and the
      // caller may already hold what was entered.
      const known = new Set([...seen.value, options.mine()])
      const record = await read(opened)
      stored.value = record
      if (known.has(textOf(record))) return
      throw new NotSentError(`The stored ${what} changed meanwhile, so yours was not saved.`)
    },
    /** The user has seen this record, or saved it. */
    markSeen: (record: T | null = stored.value): void => {
      if (record === null) return
      stored.value = record
      seen.value = new Set([...seen.value, textOf(record)])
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
