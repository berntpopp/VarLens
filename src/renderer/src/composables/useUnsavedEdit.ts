import { inject, onScopeDispose, type InjectionKey } from 'vue'
import { unsavedEdits } from '../stores/database-switch'
import { AppStateKey } from './useAppState'

/** The name of the case that a dialog edits, when it may be another one than the open one. */
export const EditedCaseNameKey: InjectionKey<() => string> = Symbol('editedCaseName')

/**
 * For a field that saves when it is left. `describe` names the field while it holds
 * something that was not saved (refused, failed, not valid, not answered), else null.
 * The user is asked about it before another database is opened.
 */
export function useUnsavedEdit(describe: () => string | null, isPerCase: () => boolean): void {
  const editedCase = inject(EditedCaseNameKey, null)
  const appState = inject(AppStateKey, null)
  const entry = (): string | null => {
    const field = describe()
    if (field === null || !isPerCase()) return field
    const name = editedCase?.() ?? appState?.selectedCaseName.value ?? ''
    return name === '' ? field : `${field}, case ${name}`
  }
  unsavedEdits.add(entry)
  onScopeDispose(() => unsavedEdits.delete(entry))
}
