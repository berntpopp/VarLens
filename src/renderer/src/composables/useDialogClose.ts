/**
 * Closing a dialog by Escape, by a click beside it or by its Close button takes the
 * forms in it along. That waits while one of them is saving, and asks before anything
 * that was entered is dropped. "Cancel" of a form says what it does and does not ask.
 */
import { inject, onScopeDispose, provide, type InjectionKey } from 'vue'

export interface OpenForm {
  isSaving: () => boolean
  /** Something was entered that is not saved. */
  isDirty: () => boolean
}
const FormsKey: InjectionKey<Set<OpenForm>> = Symbol('forms of the dialog')

/** For a form inside the dialog of another component. */
export function useOpenForm(form: OpenForm): void {
  const forms = inject(FormsKey, null)
  if (forms === null) return
  forms.add(form)
  onScopeDispose(() => forms.delete(form))
}

/** For the dialog, `own` being a form of its own; the result tells whether it may close now. */
export function useDialogClose(own?: OpenForm): () => boolean {
  const forms = new Set(own === undefined ? [] : [own])
  provide(FormsKey, forms)
  return () => {
    const open = [...forms]
    if (open.some((form) => form.isSaving())) return false
    return !open.some((form) => form.isDirty()) || window.confirm('Discard what you entered here?')
  }
}
