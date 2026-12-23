/**
 * Table loading presentation state (stale-while-revalidate).
 *
 * Splits a raw `loading` flag into what the user should see:
 *   - `firstLoad`  — nothing has been shown for this scope yet → skeleton
 *   - `refetching` — rows are on screen and being replaced → keep them
 *   - `showStale`  — delayed (150 ms / min 300 ms) dim + thin progress bar
 *   - `liveMessage` — polite screen-reader summary after each load
 *
 * Shared by the case VariantTable, the cohort CohortDataTable and the
 * Shortlist panel so all three tables behave the same (cohort parity).
 * Spec: ui-ux-audit-2026-10-06 §07 (table loading transitions).
 */
import { computed, ref, watch, type Ref } from 'vue'
import { useDelayedFlag, type DelayedFlagOptions } from './useDelayedFlag'
import type { CountState } from './useOffsetPagination'

export interface TableLoadingStateOptions extends DelayedFlagOptions {
  loading: Ref<boolean>
  totalCount: Ref<number | null | undefined>
  /** Of a paged table, whose total arrives after its rows, or not at all. */
  countState?: Ref<CountState | undefined>
  /** Noun used in the live-region announcement, e.g. "variants". */
  noun?: string
}

export const COUNT_UNAVAILABLE = 'Count not available'

export function useTableLoadingState(options: TableLoadingStateOptions) {
  const { loading, totalCount, countState, noun = 'variants', ...delays } = options
  const hasLoaded = ref(false)
  const liveMessage = ref('')

  const announce = (): void => {
    const total = totalCount.value
    if (countState?.value === 'unavailable') liveMessage.value = COUNT_UNAVAILABLE
    else {
      liveMessage.value =
        typeof total === 'number' && Number.isFinite(total)
          ? `${total.toLocaleString()} ${noun}`
          : ''
    }
  }
  const counting = computed(() => countState?.value === 'counting')
  watch([loading, counting], ([now, nowCounting], [before, beforeCounting]) => {
    if (before === true && now === false) hasLoaded.value = true
    if (now || nowCounting) return
    if (before === true || beforeCounting === true) announce()
  })

  /** Vuetify's footer text ("1-50 of 200"); without a total it names only the rows shown. */
  const pageText = computed(() => {
    if (counting.value) return '{0}-{1}, counting…'
    if (countState?.value === 'unavailable') return '{0}-{1}, count not available'
    return '$vuetify.dataFooter.pageText'
  })

  const firstLoad = computed(() => loading.value && !hasLoaded.value)
  const refetching = computed(() => loading.value && hasLoaded.value)
  const showStale = useDelayedFlag(refetching, delays)

  /** Call when the table's scope changes (e.g. another case) so it skeletons again. */
  const resetFirstLoad = (): void => {
    hasLoaded.value = false
  }

  return {
    firstLoad,
    refetching,
    showStale,
    ariaBusy: computed(() => (loading.value ? 'true' : 'false')),
    liveMessage,
    pageText,
    resetFirstLoad
  }
}
