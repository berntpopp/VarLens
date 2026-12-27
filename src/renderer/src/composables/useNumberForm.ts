import { computed, provide, shallowReactive, type ComputedRef, type InjectionKey } from 'vue'

/** A number field whose text is not usable. */
export interface InvalidNumberField {
  label: string
  message: string
  /** The field's `data-problem-key`, when it has one. */
  key?: string
}

/**
 * The number fields of a form with a commit button (Import, Run, Save). While
 * one of them holds unusable text the form must not be committed: the model
 * then still has the value from before the edit, which is not what is on screen.
 */
export interface NumberForm {
  invalid: ComputedRef<InvalidNumberField[]>
  /** For DecimalField: null when its text is usable or the field is gone. */
  report: (field: symbol, problem: InvalidNumberField | null) => void
}

export const NumberFormKey: InjectionKey<NumberForm> = Symbol('numberForm')

export function createNumberForm(): NumberForm {
  const fields = shallowReactive(new Map<symbol, InvalidNumberField>())
  return {
    invalid: computed(() => [...fields.values()]),
    report: (field, problem) => {
      if (problem === null) fields.delete(field)
      else fields.set(field, problem)
    }
  }
}

/** Creates the form and hands it to the number fields below this component. */
export function useNumberForm(): NumberForm {
  const form = createNumberForm()
  provide(NumberFormKey, form)
  return form
}
