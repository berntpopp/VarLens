<template>
  <SlimFilterToolbar
    :filtered-count="totalCount ?? 0"
    :total-count="null"
    :count-state="countState"
    :has-active-filters="mergedHasActiveFilters"
    :has-clearable-state="props.hasSort"
    :active-filter-count="activeFilterCount"
    :active-filters-list="mergedActiveFilters"
    :exporting="exporting"
    :export-blocked-reason="writeBlockedReason"
    :export-formats="isWebRuntime()"
    :columns="columns"
    @clear-all="handleClearAll"
    @focus-lost="searchFieldRef?.focus({ openList: false })"
    @clear-filter="handleClearFilter"
    @open-filter-drawer="filterDrawerOpen = true"
    @open-columns-drawer="columnsDrawerOpen = true"
    @export="handleExport"
  >
    <template #filters>
      <DslSearchBar
        ref="searchFieldRef"
        :raw-input="dslInput"
        :suggestions="dslSuggestions"
        :is-dsl-mode="isDslMode"
        :errors="dslErrors"
        :not-applied="isDraftPending"
        class="filter-search-input mr-2"
        @update:raw-input="dslInput = $event"
        @apply="applyDslFilters()"
        @clear="handleDslClear"
        @select-suggestion="applySuggestion"
      />

      <IconButton
        label="Starred variants only"
        :tooltip="
          filters.starredOnly
            ? 'Showing starred only — click to clear'
            : 'Show starred variants only'
        "
        :pressed="filters.starredOnly"
        :color="filters.starredOnly ? 'star' : undefined"
        :variant="filters.starredOnly ? 'flat' : 'text'"
        :icon="filters.starredOnly ? mdiStar : mdiStarOutline"
        @click="filters.starredOnly = !filters.starredOnly"
      />

      <IconButton
        label="Commented variants only"
        :tooltip="
          filters.hasCommentOnly
            ? 'Showing commented only — click to clear'
            : 'Show variants with comments only'
        "
        :pressed="filters.hasCommentOnly"
        :color="filters.hasCommentOnly ? 'primary' : undefined"
        :variant="filters.hasCommentOnly ? 'flat' : 'text'"
        :icon="filters.hasCommentOnly ? mdiCommentText : mdiCommentTextOutline"
        @click="filters.hasCommentOnly = !filters.hasCommentOnly"
      />

      <IconButton
        label="Unreviewed hot variants only"
        tooltip="Show only unreviewed hot variants (HIGH impact or ClinVar P/LP without ACMG, star, comment, or tag)"
        :pressed="Boolean(filters.unreviewedHotOnly)"
        :color="filters.unreviewedHotOnly ? 'error' : undefined"
        :variant="filters.unreviewedHotOnly ? 'flat' : 'text'"
        :icon="mdiFireAlert"
        @click="filters.unreviewedHotOnly = !filters.unreviewedHotOnly"
      />

      <v-chip-group v-model="filters.acmgClassifications" multiple class="flex-nowrap">
        <v-chip
          v-for="cls in acmgFilterOptions"
          :key="cls.value"
          :value="cls.value"
          :color="cls.color"
          filter
          variant="outlined"
          size="small"
        >
          {{ cls.label }}
        </v-chip>
      </v-chip-group>

      <FilterTypeNarrowingChip
        :column-filters="filters.columnFilters"
        @clear-filter="handleClearTypeFilter"
      />
    </template>

    <template #preset-bar>
      <PresetBar
        :visible-presets="visiblePresets"
        :is-preset-active="isPresetActive"
        :has-active-filters="mergedHasActiveFilters"
        @toggle="handlePresetToggle"
        @save="showSavePresetDialog = true"
        @manage="showManagePresetsDialog = true"
      />
    </template>

    <template #drawers>
      <ColumnsDrawer
        v-if="columns && columns.length > 0"
        v-model:open="columnsDrawerOpen"
        :columns="columns"
        :visible-columns="visibleColumns"
        table-id="cohort-table"
        @toggle:column="handleToggleColumn"
        @reorder="handleReorderColumns"
        @reset="handleResetColumns"
      />
      <CohortFilterDrawer v-model:open="filterDrawerOpen" />
      <PresetSaveDialog
        v-model="showSavePresetDialog"
        :saving="savingPreset"
        :error="savePresetError"
        @save="handleSavePreset"
      />
      <PresetManageDialog
        v-model="showManagePresetsDialog"
        :presets="allPresets"
        @toggle-visibility="handleToggleVisibility"
        @delete="handleDeletePreset"
      />
    </template>
  </SlimFilterToolbar>
</template>

<script setup lang="ts">
import IconButton from '../common/IconButton.vue'
import { ref, computed, toRef, watch, provide, onMounted } from 'vue'
import type { CountState } from '../../composables/useOffsetPagination'
import { useFilters } from '../../composables/useFilters'
import { useFilterEmitScheduler } from '../../composables/useFilterEmitScheduler'
import { useFilterPresetActions } from '../../composables/useFilterPresetActions'
import { useQuery } from '@pinia/colada'
import { caseIdsQuery } from '../../queries/cases'
import { queryKeys } from '../../queries/keys'
import { mergeCohortInfoFields } from '../../../../shared/utils/case-info-fields'
import SlimFilterToolbar from '../SlimFilterToolbar.vue'
import DslSearchBar from '../DslSearchBar.vue'
import { useDslFilterIntegration } from '../../composables/useDslFilterIntegration'
import ColumnsDrawer from '../ColumnsDrawer.vue'
import CohortFilterDrawer from './CohortFilterDrawer.vue'
import PresetBar from '../PresetBar.vue'
import PresetSaveDialog from '../PresetSaveDialog.vue'
import PresetManageDialog from '../PresetManageDialog.vue'
import type { ActiveFilter } from '../../../../shared/types/filters'
import type { CohortVariant } from '../../../../shared/types/cohort'
import type { ColumnFilterMeta, ColumnFiltersParam } from '../../../../shared/types/column-filters'
import type { CohortFilterDrawerState } from './cohortFilterDrawerTypes'
import FilterTypeNarrowingChip from '../filters/FilterTypeNarrowingChip.vue'
import { buildColumnFilterChips } from '../../utils/filters/activeFilters'
import {
  mdiCommentText,
  mdiCommentTextOutline,
  mdiFireAlert,
  mdiStar,
  mdiStarOutline
} from '@mdi/js'
import { ACMG_FILTER_OPTIONS, isFilterGroupActive as isGroupActive } from '../../utils/filters'
import { logService } from '../../services/LogService'
import { formatError } from '../../utils/ipc-result'
import { unwrapIpcResult } from '../../../../shared/types/errors'
import { useApiService } from '../../composables/useApiService'
import { getCurrentUnsupportedReason, type CapabilityPath } from '../../utils/backend-capabilities'
import { isWebRuntime } from '../../utils/runtime-mode'
import { usePermissions } from '../../composables/usePermissions'
import type { ExportFormat } from '../../../../shared/ipc/domains/export'

interface Props {
  totalCount: number | null
  countState?: CountState
  columns: Array<{ key: string; title: string }>
  visibleColumns: string[]
  exporting: boolean
  /** Stored values per column, offered in the drawer */
  columnMeta: ColumnFilterMeta[]
  hasSort?: boolean
  columnActiveFilters?: ActiveFilter[]
}

const props = defineProps<Props>()

const { api } = useApiService()

function warnUnsupported(reason: string): void {
  logService.warn(reason, 'backend-capabilities')
}

async function canUseOrWarn(path: CapabilityPath): Promise<boolean> {
  const reason = await getCurrentUnsupportedReason(path)
  if (reason !== null) {
    warnUnsupported(reason)
    return false
  }
  return true
}

const emit = defineEmits<{
  'filter-change': []
  'clear-all': []
  'clear-filter': [filterId: string]
  'clear-column-filter': [columnKey: string]
  'clear-column-filters': []
  export: [format?: ExportFormat]
  'toggle-column': [key: string]
  'reorder-columns': [keys: string[]]
  'reset-columns': []
}>()

const {
  filters,
  searchTerm,
  selectedImpactPresets,
  hasActiveFilters,
  activeFiltersList,
  clearAllFilters,
  clearFilter
} = useFilters()

const {
  allPresets,
  visiblePresets,
  isPresetActive,
  loadPresets,
  clearActivePresets,
  showSavePresetDialog,
  showManagePresetsDialog,
  savingPreset,
  savePresetError,
  handlePresetToggle,
  handleSavePreset,
  handleToggleVisibility,
  handleDeletePreset
} = useFilterPresetActions({
  view: 'cohort',
  filters,
  impactPresets: selectedImpactPresets,
  canUsePresets: () => canUseOrWarn('workflow.filterPresets')
})

const columnsDrawerOpen = ref(false)
const filterDrawerOpen = ref(false)
const acmgFilterOptions = ACMG_FILTER_OPTIONS

const mergedActiveFilters = computed<ActiveFilter[]>(() => [
  ...activeFiltersList.value,
  ...(props.columnActiveFilters ?? []),
  ...buildColumnFilterChips(dslColumnFilters.value, 'dsl')
])

const mergedHasActiveFilters = computed(
  () =>
    hasActiveFilters.value || (props.columnActiveFilters ?? []).length > 0 || hasDslFilters.value
)

const activeFilterCount = computed(() => mergedActiveFilters.value.length)
const geneSymbolSuggestions = ref<string[]>([])
const loadingGeneSuggestions = ref(false)

const isFilterGroupActive = (groupId: string): boolean =>
  isGroupActive(
    groupId,
    { ...filters.value, searchQuery: searchTerm.value },
    selectedImpactPresets.value
  )

let geneSearchSeq = 0

/**
 * Search gene symbols for autocomplete suggestions
 */
const searchGeneSymbols = async (query: string) => {
  const seq = ++geneSearchSeq
  if (!query || query.length < 2) {
    geneSymbolSuggestions.value = []
    loadingGeneSuggestions.value = false
    return
  }

  if (api == null) return

  if (!(await canUseOrWarn('cohort.query'))) {
    if (seq === geneSearchSeq) geneSymbolSuggestions.value = []
    return
  }

  loadingGeneSuggestions.value = true
  try {
    const result = unwrapIpcResult(
      await api.cohort.getVariants({
        gene_symbol: query,
        limit: 100,
        _count_needed: false
      })
    )
    if (seq !== geneSearchSeq) return

    const variants: CohortVariant[] = result?.data ?? []
    geneSymbolSuggestions.value = [
      ...new Set(variants.map((v) => v.gene_symbol).filter((s): s is string => s !== null))
    ]
  } catch (e) {
    if (seq !== geneSearchSeq) return
    logService.warn('Gene symbol autocomplete failed: ' + formatError(e), 'filters')
    geneSymbolSuggestions.value = []
  } finally {
    if (seq === geneSearchSeq) loadingGeneSuggestions.value = false
  }
}

const { emitNow: emitFilterChange, onStateChange } = useFilterEmitScheduler(() =>
  emit('filter-change')
)
// searchTerm is outside `filters` (P0-4), DSL-debounced upstream; typed fields wait 250 ms
const cohortFilterKey = computed(() => JSON.stringify({ ...filters.value, q: searchTerm.value }))
watch(cohortFilterKey, onStateChange)
watch(selectedImpactPresets, () => emitFilterChange())

// Every case id in the database: the scope of the extension column metadata,
// type-presence queries in the cohort drawer, and cohort INFO autocomplete.
const { data: caseIds } = useQuery(caseIdsQuery)
const cohortCaseIds = computed(() => caseIds.value ?? [])

const { data: cohortInfoFieldsData } = useQuery(() => ({
  key: [
    ...queryKeys.root(),
    'cohort',
    'info-fields',
    [...cohortCaseIds.value].sort((a, b) => a - b).join(',')
  ] as const,
  query: async () => {
    // Batch in groups of 5 rather than saturating IPC/HTTP with 50 parallel calls.
    const ids = cohortCaseIds.value.slice(0, 50)
    const dictionaries: Array<string | null | undefined> = []
    for (let i = 0; i < ids.length; i += 5) {
      const batch = ids.slice(i, i + 5)
      const settled = await Promise.allSettled(
        batch.map(
          async (id) => unwrapIpcResult(await api!.caseMetadata.getDataInfo(id))?.field_dictionary
        )
      )
      for (const r of settled) {
        dictionaries.push(r.status === 'fulfilled' ? r.value : undefined)
      }
    }
    return mergeCohortInfoFields(dictionaries)
  },
  staleTime: Infinity,
  enabled: api?.caseMetadata?.getDataInfo !== undefined && cohortCaseIds.value.length > 0
}))

// DSL search integration — same composable as variant table (DRY)
const {
  dslInput,
  dslSuggestions,
  isDslMode,
  dslErrors,
  isDraftPending,
  dslColumnFilters,
  hasDslFilters,
  applyDslFilters,
  handleDslClear,
  removeDslCondition,
  applySuggestion
} = useDslFilterIntegration({
  urlRoute: 'cohort',
  scope: 'cohort',
  presets: () => allPresets.value,
  infoFields: () => cohortInfoFieldsData.value ?? [],
  searchQueryRef: searchTerm,
  emitFilters: emitFilterChange,
  clearConflictingDrawerFields: (columnFilters) => {
    if ('gnomad_af' in columnFilters) filters.value.maxGnomadAf = null
    if ('cadd' in columnFilters) filters.value.minCadd = null
  },
  activatePreset: (id) => {
    if (!isPresetActive(id)) void handlePresetToggle(id)
  }
})

/** Clear all extension column filters (`${typeKey}.*`) for a given variant type (sv/cnv/str). */
function handleClearTypeFilter(typeKey: string): void {
  const next: ColumnFiltersParam = { ...filters.value.columnFilters }
  for (const key of Object.keys(next)) {
    if (key.startsWith(`${typeKey}.`)) delete next[key]
  }
  filters.value.columnFilters = next
}

// Provide shared filter state for CohortFilterDrawer (via provide/inject)
provide<CohortFilterDrawerState>('cohortFilterDrawerState', {
  filters,
  searchText: searchTerm,
  selectedImpactPresets,
  geneSymbolSuggestions,
  loadingSuggestions: loadingGeneSuggestions,
  columnMeta: toRef(props, 'columnMeta'),
  hasActiveFilters,
  activeFilterCount,
  activeFiltersList,
  isFilterGroupActive,
  clearAllFilters,
  clearFilter,
  searchGeneSymbols,
  visiblePresets,
  isPresetActive,
  onPresetToggle: handlePresetToggle,
  onPresetSave: () => {
    showSavePresetDialog.value = true
  },
  onPresetManage: () => {
    showManagePresetsDialog.value = true
  },
  hasActiveFiltersForSave: mergedHasActiveFilters,
  dslInput,
  dslSuggestions,
  isDslMode,
  dslErrors,
  isDraftPending,
  onDslApply: () => applyDslFilters(),
  onDslClear: handleDslClear,
  onDslSuggestionSelect: applySuggestion,
  cohortCaseIds,
  onColumnFiltersUpdate: (value) => {
    filters.value.columnFilters = value
  },
  onClearTypeFilter: handleClearTypeFilter
})

const handleClearAll = () => {
  handleDslClear() // Must be first — clears dslColumnFilters before filter watchers fire
  clearAllFilters()
  clearActivePresets()
  emit('clear-column-filters')
  emit('clear-all')
}

const handleClearFilter = (filterId: string) => {
  if (filterId.startsWith('dsl:')) {
    removeDslCondition(filterId.slice(4))
  } else if (filterId.startsWith('col:')) {
    emit('clear-column-filter', filterId.slice(4))
  } else {
    clearFilter(filterId)
    emit('clear-filter', filterId)
  }
}

const handleToggleColumn = (key: string) => emit('toggle-column', key)
const handleReorderColumns = (keys: string[]) => emit('reorder-columns', keys)
const handleResetColumns = () => emit('reset-columns')
const { writeBlockedReason } = usePermissions()
const handleExport = (format?: ExportFormat) => emit('export', format)

onMounted(async () => {
  const presetReason = await getCurrentUnsupportedReason('workflow.filterPresets')
  if (presetReason !== null) {
    warnUnsupported(presetReason)
    return
  }
  await loadPresets()
})

const searchFieldRef = ref<InstanceType<typeof DslSearchBar> | null>(null)

defineExpose({
  dslColumnFilters,
  focusSearch: () => searchFieldRef.value?.focus(),
  toggleFilterDrawer: () => (filterDrawerOpen.value = !filterDrawerOpen.value),
  toggleColumnsDrawer: () => (columnsDrawerOpen.value = !columnsDrawerOpen.value),
  handleClearAll,
  handleClearFilter,
  activeFilters: mergedActiveFilters,
  visiblePresets,
  togglePreset: handlePresetToggle
})
</script>

<style scoped>
.filter-search-input {
  min-width: 8rem;
  max-width: 320px;
  flex-shrink: 1;
  flex-grow: 1;
}
</style>
