<template>
  <div class="cohort-content">
    <div class="cohort-header d-flex align-center ga-2 pa-2 flex-grow-0">
      <v-select
        v-model="genomeBuild"
        :items="availableBuilds"
        :item-title="buildTitle"
        item-value="build"
        density="compact"
        variant="outlined"
        hide-details
        label="Genome Build"
        style="max-width: 220px"
        @update:model-value="unavailableBuild = null"
      />
      <v-select
        v-model="selectedVariantType"
        :items="variantTypeOptions"
        item-title="label"
        item-value="value"
        density="compact"
        variant="outlined"
        hide-details
        label="Variant Type"
        style="max-width: 180px"
      />
      <v-spacer />
    </div>
    <v-alert
      v-if="unavailableBuild !== null"
      type="warning"
      variant="tonal"
      density="compact"
      closable
      class="mx-2 mb-2 flex-grow-0"
      data-testid="cohort-unavailable-build"
      @click:close="unavailableBuild = null"
    >
      The linked genome build {{ unavailableBuild }} is not in this database. Showing
      {{ genomeBuild }} instead.
    </v-alert>

    <v-tabs v-model="activeTab" color="primary" density="compact" class="cohort-tabs flex-grow-0">
      <v-tab value="variants">Variants</v-tab>
      <v-tab value="burden">Gene Burden</v-tab>
    </v-tabs>

    <v-tabs-window
      v-model="activeTab"
      class="flex-grow-1 cohort-tabs-window"
      style="overflow: hidden"
      transition="none"
      reverse-transition="none"
    >
      <v-tabs-window-item value="variants" class="fill-height">
        <CohortTable
          ref="cohortTableRef"
          @navigate-to-case="$emit('navigate-to-case', $event)"
          @row-click="$emit('row-click', $event)"
          @deselect="$emit('deselect')"
        />
      </v-tabs-window-item>
      <v-tabs-window-item value="burden" class="fill-height" style="overflow-y: auto">
        <GeneBurdenView v-if="burdenMounted" ref="burdenViewRef" />
      </v-tabs-window-item>
    </v-tabs-window>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, provide, onActivated, onDeactivated, onMounted, watch } from 'vue'
import CohortTable from './CohortTable.vue'
import GeneBurdenView from './association/GeneBurdenView.vue'
import { FiltersKey, createFilters } from '../composables/useFilters'
import { CohortDataKey, useCohortData } from '../composables/useCohortData'
import { useAnalysisGroups } from '../composables/useAnalysisGroups'
import { useAppState } from '../composables/useAppState'
import { useDatabaseStore } from '../stores/databaseStore'
import { useLiveDataSignal } from '../composables/useLiveDataSignal'
import { useTags } from '../composables/useTags'
import type { CohortVariant } from '../../../shared/types/cohort'
import type { AvailableBuild } from '../../../shared/types/database'
import type { GeneCarriers } from '../config/proteinViewConfig'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { useUrlParam } from '../composables/useUrlState'
import { useFilterUrlParam } from '../composables/useViewUrlBindings'
import { useCohortBuildUrlParam } from '../composables/useCohortBuildUrlParam'
import type { CarrierTarget } from '../composables/useCarrierTarget'
import { providePanelResolutionStatus } from '../composables/usePanelResolutionStatus'
import { useDeletedFilterValues } from '../composables/useDeletedFilterValues'
import { usePanelFilterSync } from '../composables/usePanelFilterSync'
import { AnnotationBuildKey } from '../composables/useAnnotations'

// Create and provide filter state for child components (CohortTable, CohortFilterBar)
const { getTags, loadTags } = useTags()
const { groups, loadGroups } = useAnalysisGroups()
const filtersInstance = createFilters({
  tag: (id) => getTags().find((tag) => tag.id === id)?.name,
  family: (id) => groups.value.find((group) => group.id === id)?.name
})
provide(FiltersKey, filtersInstance)

// Create and provide cohort data state so the genome build / variant type
// selectors in this header share the same refs as the CohortTable below.
// CohortTable's internal useCohortData() call will inject this same instance.
const cohortDataInstance = useCohortData()
provide(CohortDataKey, cohortDataInstance)
const { genomeBuild, selectedVariantType, availableBuilds, loadAvailableBuilds } =
  cohortDataInstance
// Global annotations are keyed by build (#577): the table reads the selected one's.
provide(AnnotationBuildKey, genomeBuild)

// Warn (in the filter bar) when genes of the active panel have no coordinates
// for the selected genome build — same warning as the case view.
providePanelResolutionStatus({
  panelIds: () => filtersInstance.filters.value.activePanelIds,
  genomeBuild
})

// URL state (cohort parity with the case view): genome build `build`, filters
// `f`, variant type `type`; search `q` and sort `sort` are bound by
// CohortFilterBar / CohortTable.
const { unavailableBuild, validateLinkedBuild } = useCohortBuildUrlParam({
  genomeBuild,
  availableBuilds
})
useFilterUrlParam('cohort', filtersInstance.filters, filtersInstance.selectedImpactPresets)
usePanelFilterSync(filtersInstance.filters)
useDeletedFilterValues(filtersInstance.filters)
useUrlParam({
  route: 'cohort',
  key: 'type',
  priority: 1,
  history: 'replace',
  read: () => (selectedVariantType.value === 'snv' ? undefined : selectedVariantType.value),
  apply: (value) => {
    const type = value === 'sv' || value === 'cnv' || value === 'str' ? value : 'snv'
    selectedVariantType.value = type
  }
})

// Vuetify passes the bare value of a selected build that has no case left.
const buildTitle = (item: AvailableBuild | string): string =>
  typeof item === 'string' ? item : `${item.build} (${item.caseCount} cases)`

const variantTypeOptions = [
  { value: 'snv', label: 'SNV/Indel' },
  { value: 'sv', label: 'SV' },
  { value: 'cnv', label: 'CNV' },
  { value: 'str', label: 'STR' }
]

// KeepAlive stale data detection: refresh if data changed while view was cached
const { dataGeneration } = useAppState()
const lastSeenGeneration = ref(dataGeneration.value)

// Defer GeneBurdenView mount until the burden tab is first activated.
// Prevents N+1 IPC calls (getFullMetadata per case) from firing when
// the user only visits the Variants tab.
const burdenMounted = ref(false)

defineEmits<{
  'navigate-to-case': [target: CarrierTarget]
  'row-click': [variant: CohortVariant]
  deselect: []
}>()

const activeTab = ref('variants')
provide(
  'cohortVariantsTabActive',
  computed(() => activeTab.value === 'variants')
)
const cohortTableRef = ref<InstanceType<typeof CohortTable> | null>(null)
const burdenViewRef = ref<InstanceType<typeof GeneBurdenView> | null>(null)

// Mount GeneBurdenView on first tab switch (stays mounted for KeepAlive)
watch(activeTab, (tab) => {
  if (tab === 'burden' && !burdenMounted.value) {
    burdenMounted.value = true
  }
})

const refresh = async (): Promise<void> => {
  if (activeTab.value === 'variants') {
    await cohortTableRef.value?.refresh()
  } else {
    await burdenViewRef.value?.refresh()
  }
}

onMounted(async () => {
  void loadTags()
  void loadGroups()
  try {
    await loadAvailableBuilds()
    validateLinkedBuild()
  } catch (error) {
    logService.error('Failed to load available genome builds: ' + formatError(error), 'cohort')
  }
})

// Refetch cohort data when the user changes genome build or variant type.
// Skip the initial `ref` assignment — refresh() is a no-op before the table
// has mounted, and the first table fetch already uses the current values.
watch([genomeBuild, selectedVariantType], async () => {
  try {
    await refresh()
  } catch (error) {
    logService.error(
      'Failed to refresh cohort view after selector change: ' + formatError(error),
      'cohort'
    )
  }
})

// Cases added while the view is on screen (a batch import finishing files):
// refresh the table page, the summary and the genome-build counts in place,
// from the same signal that refreshes the case list, so the header numbers
// agree. A hidden view catches up when it is shown again.
const { liveDataGeneration } = useLiveDataSignal()
const lastSeenLiveGeneration = ref(liveDataGeneration.value)
const viewActive = ref(true)

const softRefresh = async (): Promise<void> => {
  lastSeenLiveGeneration.value = liveDataGeneration.value
  try {
    await Promise.all([loadAvailableBuilds(), cohortTableRef.value?.softRefresh()])
  } catch (error) {
    logService.error(
      'Failed to refresh cohort view after an import: ' + formatError(error),
      'cohort'
    )
  }
}

watch(liveDataGeneration, () => {
  if (viewActive.value) void softRefresh()
})

// Cases imported or deleted, also in another session: the event that reloads
// the table announces it. A hidden view does not hear it and asks when shown.
watch(cohortDataInstance.summaryStale, (stale, wasStale) => {
  if (wasStale && !stale) void loadAvailableBuilds()
})

// The user's filters, genome build and variant type survive an import or a
// deleted case; they are only dropped with the database they were chosen in.
const databaseStore = useDatabaseStore()
let seenDatabase = databaseStore.revision
const databaseWasSwitched = (): boolean => {
  const current = databaseStore.revision
  // Not known yet at startup (0), or closed until the next one opens.
  if (current === 0 || databaseStore.noDatabaseOpen || current === seenDatabase) return false
  const isFirst = seenDatabase === 0
  seenDatabase = current
  return !isFirst
}

const resetAndReloadForDataChange = async (): Promise<void> => {
  lastSeenGeneration.value = dataGeneration.value
  lastSeenLiveGeneration.value = liveDataGeneration.value
  const switched = databaseWasSwitched()
  cohortDataInstance.reset({ keepScope: !switched })
  if (switched) filtersInstance.reset()
  try {
    await loadAvailableBuilds() // falls back when the kept build has no case left
    validateLinkedBuild()
    await refresh()
  } catch (error) {
    logService.error(
      'Failed to refresh cohort view after a data change: ' + formatError(error),
      'cohort'
    )
  }
}

watch(dataGeneration, () => {
  if (viewActive.value && dataGeneration.value !== lastSeenGeneration.value) {
    void resetAndReloadForDataChange()
  }
})

onDeactivated(() => {
  viewActive.value = false
})

onActivated(async () => {
  viewActive.value = true
  if (dataGeneration.value !== lastSeenGeneration.value) {
    await resetAndReloadForDataChange()
  } else if (liveDataGeneration.value !== lastSeenLiveGeneration.value) {
    await softRefresh()
  } else {
    await loadAvailableBuilds()
  }
})

// Shortcut target: only while the Variants tab (and so its filter bar) is visible.
const filterBar = computed(() =>
  activeTab.value === 'variants' ? (cohortTableRef.value?.filterBar ?? null) : null
)

const queryGeneCarriers = async (gene: string): Promise<GeneCarriers> =>
  (await cohortTableRef.value?.queryGeneCarriers(gene)) ?? { rows: [], total: 0 }

defineExpose({ refresh, filterBar, queryGeneCarriers })
</script>

<style scoped>
/* Same viewport-fill + short-viewport scroll contract as CaseView's
   .case-content: the tab window keeps a rem minimum (filter bar + ~5 rows)
   and this container scrolls when zoom or a short window cannot fit it. */
.cohort-content {
  display: flex;
  flex-direction: column;
  height: calc(100dvh - var(--app-bar-height, 48px) - var(--v-layout-bottom, 32px));
  overflow-x: hidden;
  overflow-y: auto;
}

/* Filter bar (~8rem, ~16rem once the preset chips wrap on phones) + a 20rem table */
.cohort-tabs-window {
  min-height: 28rem;
}

@media (max-width: 599.98px) {
  .cohort-tabs-window {
    min-height: 36rem;
  }
}

.cohort-header,
.cohort-tabs {
  flex-shrink: 0;
}

.cohort-tabs :deep(.v-tab--selected) {
  font-weight: 700;
  background-color: rgba(var(--v-theme-primary), 0.12);
  border-bottom: 3px solid rgb(var(--v-theme-primary));
}

.cohort-tabs :deep(.v-tab:not(.v-tab--selected)) {
  opacity: 0.6;
}

/* Prevent dual-display glitch during tab switch (Vuetify bug #19682).
   Use height: 100% instead of auto to maintain flex height chain for pagination. */
.cohort-tabs-window :deep(.v-window__container) {
  display: block !important;
  height: 100% !important;
  transition: none !important;
}

/* Ensure tab window items fill their container height */
.cohort-tabs-window :deep(.v-window-item) {
  height: 100%;
}

.cohort-tabs-window :deep(.v-window-item:not(.v-window-item--active)) {
  display: none !important;
}
</style>
