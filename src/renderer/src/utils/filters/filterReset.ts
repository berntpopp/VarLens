import { ref, type InjectionKey, type Ref } from 'vue'
import type { FilterState } from '../../../../shared/types/filters'
import { createViewFilterState, type FilterView } from '../../../../shared/filters/filterDefaults'

/**
 * How often a filter state was reset. A number field that holds unusable text
 * has no value, so a reset changes nothing it could see: it watches this count
 * to drop its text and error. Kept per state ref, so that the case and the
 * cohort view do not reset each other's fields.
 */
const resetCounts = new WeakMap<object, Ref<number>>()

export function filterResetCount(filters: object): Ref<number> {
  let count = resetCounts.get(filters)
  if (count === undefined) resetCounts.set(filters, (count = ref(0)))
  return count
}

/** Every filter back to its default ("Clear all", another case or database). */
export function resetFilterState(filters: Ref<FilterState>, view: FilterView = 'case'): void {
  Object.assign(filters.value, createViewFilterState(view))
  filterResetCount(filters).value++
}

/** Provided by the filter drawers to the number fields inside them. */
export const FilterResetCountKey: InjectionKey<Ref<number>> = Symbol('filterResetCount')
