/**
 * What happens on the page around the opening of another database. Its ids belong
 * to other cases there, so what was typed for the old one is saved first, and
 * nothing more can be typed or clicked until the new one is shown.
 */
import { nextTick, onScopeDispose } from 'vue'
import type { DatabaseOpenResult, WindowAPI } from '../../../shared/types/api'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { useCapabilityStore } from './capabilityStore'

export const STILL_SAVING =
  'A change is still being saved, so no other database was opened. Try again in a moment.'
export const NOT_SAVED =
  'Something typed here is not saved, so no other database was opened. ' +
  'Check the marked or open field, then try again.'

const unsavedEdits = new Set<() => boolean>()

/**
 * For a field that saves when it is left: true while it holds something that was
 * not saved (refused, failed, not valid). No other database is opened then.
 */
export function useUnsavedEdit(isUnsaved: () => boolean): void {
  unsavedEdits.add(isUnsaved)
  onScopeDispose(() => unsavedEdits.delete(isUnsaved))
}

type LeaveQuestion = () => Promise<boolean> | null
let askToLeave: LeaveQuestion = () => null

/** The shell's question about unsaved work; null when there is none, true: go on. */
export function setDatabaseSwitchQuestion(question: LeaveQuestion): void {
  askToLeave = question
}

/** Asks about unsaved work; false when the user stays. Before a dialog covers the question. */
export async function confirmDatabaseSwitch(): Promise<boolean> {
  return (await askToLeave()) !== false
}

/** The body also holds the dialog layer. Returns how to unlock it. */
function lockPage(focused: Element | null): () => void {
  document.body.inert = true
  return () => {
    document.body.inert = false
    const isLost = document.activeElement === null || document.activeElement === document.body
    if (isLost && focused instanceof HTMLElement && focused.isConnected) focused.focus()
  }
}

/**
 * Runs `open`, then `show` with its result if it succeeded. Does not reach `open`
 * while something is unsaved: the result then says so, or nothing if the user stays.
 */
export async function switchDatabase(
  api: WindowAPI,
  open: () => Promise<DatabaseOpenResult>,
  show: (result: DatabaseOpenResult) => void
): Promise<DatabaseOpenResult> {
  useCapabilityStore().requireCapability('localDatabaseFiles')
  const focused = document.activeElement
  // Fields save when they are left; this also ends the edit for the question below.
  if (focused instanceof HTMLElement) focused.blur()
  if (!(await confirmDatabaseSwitch())) return { success: false }

  const unlock = lockPage(focused)
  try {
    if (!unwrapIpcResult(await api.database.finishWrites())) {
      return { success: false, error: STILL_SAVING }
    }
    if ([...unsavedEdits].some((isUnsaved) => isUnsaved())) {
      return { success: false, error: NOT_SAVED }
    }
    const result = await open()
    if (result.success) {
      show(result)
      await nextTick() // the old views are unmounted, and what they sent was refused
      unwrapIpcResult(await api.database.viewsReplaced())
    }
    return result
  } finally {
    unlock()
  }
}
