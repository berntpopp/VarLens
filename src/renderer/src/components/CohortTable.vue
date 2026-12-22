<template>
  <div class="cohort-table-container">
    <!-- IPC Error Banner -->
    <QueryErrorAlert :error="error" :stale="variants.length > 0" @retry="handleRetry" />

    <!-- The summary is rebuilt whenever cases are imported or deleted -->
    <CohortRebuildNotice
      :stale="summaryStale"
      :phase-label="rebuildPhaseLabel"
      :phase-index="rebuildPhaseIndex"
      :phase-total="rebuildPhaseTotal"
    />

    <!-- Filter Bar -->
    <!--
      Rendered in the same frame as the table (no deferred mount): mounting it
      after the column metadata arrived pushed the already-painted table down
      by the bar's height (cohort-switch CLS 0.18 on mobile). The bar takes no
      column metadata, so it has nothing to wait for. The case view still
      defers FilterToolbar, but only while the Shortlist tab hides it.
    -->
    <CohortFilterBar
      ref="cohortFilterBarRef"
      :total-count="totalCount"
      :columns="orderedColumns.map((h) => ({ key: h.key, title: h.title }))"
      :visible-columns="visibleHeaders.map((h) => h.key)"
      :exporting="exporting"
      :column-meta="columnMeta"
      :has-sort="hasSort"
      :column-active-filters="cohortDataTableRef?.columnActiveFilters ?? []"
      @filter-change="handleFilterChange"
      @clear-all="handleClearAll"
      @clear-filter="handleClearFilter"
      @clear-column-filter="handleClearColumnFilter"
      @clear-column-filters="handleClearColumnFilters"
      @export="handleExport"
      @toggle-column="(k: string) => toggleColumnVisibility(k, isColumnShown(k))"
      @reorder-columns="setColumnOrder"
      @reset-columns="resetToDefaults"
    />

    <!-- Data Table -->
    <CohortDataTable
      ref="cohortDataTableRef"
      v-model:page="page"
      v-model:items-per-page="itemsPerPage"
      v-model:sort-by="sortBy"
      :variants="variants"
      :total-count="totalCount"
      :loading="loading"
      :headers="visibleHeaders"
      :column-meta="columnMeta"
      :selected-variant-key="selectedVariantKey"
      :is-global-starred="isGlobalStarred"
      :get-global-acmg-classification="getGlobalAcmgClassification"
      :get-global-comment="getGlobalComment"
      :has-acmg-evidence="hasAcmgEvidence"
      :active-filters="cohortFilterBarRef?.activeFilters"
      :load-failed="error !== null"
      @update:options="loadCachedPage"
      @row-click="handleRowClick"
      @star-toggle="handleStarToggle"
      @acmg-select="handleAcmgSelect"
      @acmg-evidence-click="handleAcmgEvidenceClick"
      @comment-click="handleCommentClick"
      @navigate-to-case="handleNavigateToCase"
      @column-filters-change="handleColumnFiltersChange"
      @deselect="
        () => {
          selectedVariantKey = null
          emit('deselect')
        }
      "
      @clear-filter="cohortFilterBarRef?.handleClearFilter($event)"
      @clear-filters="cohortFilterBarRef?.handleClearAll()"
    />

    <!-- Annotation Dialogs (Comment, ACMG Evidence) -->
    <AnnotationDialogs
      ref="annotationDialogsRef"
      :case-id="null"
      annotation-scope="all"
      :annotation-actions="annotationActions"
      @changed="handleAnnotationChanged"
    />

    <!-- Export Snackbar -->
    <v-snackbar
      v-model="snackbar.visible"
      :color="snackbar.color"
      :timeout="snackbar.timeout"
      location="bottom right"
    >
      {{ snackbar.message }}
      <template #actions>
        <v-btn v-if="snackbar.actionText" variant="text" @click="snackbar.actionCallback?.()">
          {{ snackbar.actionText }}
        </v-btn>
        <v-btn variant="text" @click="snackbar.visible = false">Close</v-btn>
      </template>
    </v-snackbar>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
// Composables
import { useOffsetPagination } from '../composables/useOffsetPagination'
import { useCohortData } from '../composables/useCohortData'
import { useFilters } from '../composables/useFilters'
import { invalidateCarriers } from '../queries/carriers'
import { useAnnotations } from '../composables/useAnnotations'
import { useCohortAnnotationLoader } from '../composables/useCohortAnnotationLoader'
import { useAcmgUndo } from '../composables/useAcmgUndo'
import { useColumnPreferences } from '../composables/useColumnPreferences'
import { useApiService } from '../composables/useApiService'
import { logService } from '../services/LogService'
import { exportNotice } from '../utils/export-notice'
import { formatError } from '../utils/ipc-result'
import { traceStart, traceEnd } from '../services/PerfTrace'
import type { PerfBudgetKey } from '../../../shared/config/perf-budgets'
import { useDebounce } from '../composables/useDebounce'
import { useDeferredReload } from '../composables/useDeferredReload'
import { panelRevision, panelRevisionKey } from '../composables/usePanelRevision'
// Sub-components
import CohortFilterBar from './cohort/CohortFilterBar.vue'
import CohortDataTable from './cohort/CohortDataTable.vue'
import CohortRebuildNotice from './cohort/CohortRebuildNotice.vue'
import AnnotationDialogs from './AnnotationDialogs.vue'
import QueryErrorAlert from './table-state/QueryErrorAlert.vue'
// Column composable
import { useCohortColumns } from './cohort/useCohortColumns'
// Types
import type { CohortVariant } from '../../../shared/types/cohort'
import type { CohortQueryParams } from '../composables/useCohortData'
import type { ColumnFiltersParam } from '../../../shared/types/column-filters'
import { canonicalCohortFilterKey } from '../../../shared/filters/cohort-column-filter-keys'
import { isIpcError, unwrapIpcResult } from '../../../shared/types/errors'
import type { AcmgClassification } from '../../../shared/config/domain.config'
import { getCurrentUnsupportedReason } from '../utils/backend-capabilities'
import { isWebRuntime } from '../utils/runtime-mode'
import { stripVueProxies } from '../utils/stripVueProxies'
import {
  activeMaxCarriers,
  activeMaxGnomadAf,
  activeMaxInternalAf,
  activeMinCadd
} from '../utils/filters'
import { useCapabilityStore } from '../stores/capabilityStore'
import type { CarrierTarget } from '../composables/useCarrierTarget'
import { COHORT_CARRIER_LIMIT, type GeneCarriers } from '../config/proteinViewConfig'

// Emit for navigation and row click
const emit = defineEmits<{
  'navigate-to-case': [target: CarrierTarget]
  'row-click': [variant: CohortVariant]
  deselect: []
}>()

// API + domain composables
const { api } = useApiService()
const {
  summaryStale,
  rebuildPhaseIndex,
  rebuildPhaseTotal,
  rebuildPhaseLabel,
  columnMeta,
  genomeBuild,
  selectedVariantType,
  fetchColumnMeta,
  queryPage,
  dropPageCursors,
  cleanupListeners,
  isActive,
  activate,
  deactivate
} = useCohortData()
const { filters, searchTerm, selectedImpactPresets, clearAllFilters, clearFilter } = useFilters()
const {
  isGlobalStarred,
  getGlobalAcmgClassification,
  getGlobalAcmgEvidence,
  getGlobalComment,
  toggleGlobalStar,
  upsertGlobalComment,
  getAnnotations
} = useAnnotations()
const { setGlobalAcmgClassification, setGlobalAcmgClassificationWithEvidence } = useAcmgUndo()
const { prefs, resetToDefaults, toggleColumnVisibility, setColumnOrder } =
  useColumnPreferences('cohort-table')
const {
  orderedColumns,
  visibleHeaders,
  isVisible: isColumnShown
} = useCohortColumns(prefs, selectedVariantType)

async function getCohortQueryBlockReason(): Promise<string | null> {
  return getCurrentUnsupportedReason('cohort.query')
}

async function getCohortExportBlockReason(): Promise<string | null> {
  return getCurrentUnsupportedReason('export.cohort')
}

async function fetchSupportedCohortColumnMeta(): Promise<void> {
  const reason = await getCurrentUnsupportedReason('cohort.columnMeta')
  if (reason !== null) {
    logService.warn(reason, 'backend-capabilities')
    return
  }

  await fetchColumnMeta()
}

// Flow trace tracking
let activeFlowTraceId: string | null = null
let activeFlowBudget: PerfBudgetKey | undefined = undefined

// Ref to CohortFilterBar for accessing DSL column filters
const cohortFilterBarRef = ref<InstanceType<typeof CohortFilterBar> | null>(null)

// Per-column text filters from CohortDataTable
const cohortColumnFilters = ref<ColumnFiltersParam | undefined>(undefined)

// Sort state for filter bar
const hasSort = ref(false)

// Build cohort query params from current filter state
const buildCohortQueryParams = (): Omit<
  CohortQueryParams,
  'limit' | 'offset' | 'sort_by' | 'sort_order'
> => ({
  search_term: searchTerm.value || undefined,
  gene_symbol: filters.value.geneSymbol || undefined,
  consequences:
    selectedImpactPresets.value.length + filters.value.consequences.length > 0
      ? [...new Set([...selectedImpactPresets.value, ...filters.value.consequences])]
      : undefined,
  funcs: filters.value.funcs.length > 0 ? filters.value.funcs : undefined,
  clinvars: filters.value.clinvars.length > 0 ? filters.value.clinvars : undefined,
  gnomad_af_max: activeMaxGnomadAf(filters.value.maxGnomadAf) ?? undefined,
  cadd_min: activeMinCadd(filters.value.minCadd) ?? undefined,
  max_internal_af: activeMaxInternalAf(filters.value.maxInternalAf) ?? undefined,
  carrier_count_min:
    filters.value.minCarriers !== null && filters.value.minCarriers > 0
      ? filters.value.minCarriers
      : undefined,
  carrier_count_max: activeMaxCarriers(filters.value.maxCarriers) ?? undefined,
  starred_only: filters.value.starredOnly || undefined,
  has_comment: filters.value.hasCommentOnly || undefined,
  unreviewed_hot: filters.value.unreviewedHotOnly === true ? true : undefined,
  acmg_classifications:
    filters.value.acmgClassifications.length > 0
      ? [...filters.value.acmgClassifications]
      : undefined,
  column_filters:
    cohortColumnFilters.value != null ||
    Object.keys(cohortFilterBarRef.value?.dslColumnFilters ?? {}).length > 0 ||
    Object.keys(filters.value.columnFilters).length > 0
      ? {
          ...(cohortColumnFilters.value ?? {}),
          ...filters.value.columnFilters,
          // Canonical keys so a DSL condition replaces its header filter (`cadd` vs `cadd_phred`).
          ...Object.fromEntries(
            Object.entries(cohortFilterBarRef.value?.dslColumnFilters ?? {}).map(([key, f]) => [
              canonicalCohortFilterKey(key),
              f
            ])
          )
        }
      : undefined,
  active_panel_ids:
    filters.value.activePanelIds.length > 0 ? [...filters.value.activePanelIds] : undefined,
  panel_padding_bp:
    filters.value.activePanelIds.length > 0 ? filters.value.panelPaddingBp : undefined
})

const hasAnnotationBackedFilters = computed(
  () =>
    filters.value.starredOnly === true ||
    filters.value.hasCommentOnly === true ||
    filters.value.unreviewedHotOnly === true ||
    filters.value.acmgClassifications.length > 0
)

const {
  page,
  itemsPerPage,
  sortBy,
  items: variants,
  totalCount,
  loading,
  error,
  loadCachedPage,
  refetchCurrentPage,
  refetchFromFirstPage,
  reloadIfFiltersChanged,
  resetSort
} = useOffsetPagination<CohortVariant>({
  urlSortRoute: 'cohort',
  fetchPage: async ({ offset, limit, sortBy: sortItems, skipCount }) => {
    if (!api || !isActive.value) {
      return { data: [], total_count: 0 }
    }

    const reason = await getCohortQueryBlockReason()
    if (reason !== null) {
      logService.warn(reason, 'backend-capabilities')
      throw new Error(reason)
    }

    const sortKey = sortItems.length > 0 ? sortItems[0].key : undefined
    const sortOrder: 'asc' | 'desc' = sortItems.length > 0 ? sortItems[0].order : 'desc'

    const params: CohortQueryParams = {
      limit,
      offset,
      sort_by: sortKey,
      sort_order: sortOrder,
      ...buildCohortQueryParams(),
      _count_needed: skipCount !== true
    }

    // Cursor-aware: keyset-pages the default sort instead of OFFSET.
    return queryPage(params)
  },
  onSortChange: (sorted) => {
    hasSort.value = sorted
  },
  prefetchEnabled: isActive,
  // Scopes the page cache and lets every filter-change source converge on one query
  filterKey: computed(() =>
    JSON.stringify([
      buildCohortQueryParams(),
      genomeBuild.value,
      selectedVariantType.value,
      panelRevisionKey(filters.value.activePanelIds)
    ])
  ),
  onDataChanged: dropPageCursors
})

// Reloads requested while KeepAlive-deactivated are replayed on activation (P0-3 parity).
const { requestReload } = useDeferredReload(isActive, refetchFromFirstPage)

// The genes of an active panel were edited (also from the case view or the shell).
watch(panelRevision, () => {
  if (filters.value.activePanelIds.length > 0) void requestReload()
})

// Cases were added while the table is on screen (batch import): refetch the
// current page and the column metadata in one go, keeping
// the page, sort and filters. Deferred like any reload while hidden.
const { requestReload: softRefresh } = useDeferredReload(isActive, async () => {
  await Promise.all([fetchSupportedCohortColumnMeta(), refetchCurrentPage()])
})

// Local state
const selectedVariantKey = ref<string | null>(null)
const annotationDialogsRef = ref<InstanceType<typeof AnnotationDialogs> | null>(null)
// Stable reference: an inline arrow would re-render the whole data table on every render
const hasAcmgEvidence = (item: CohortVariant): boolean =>
  annotationDialogsRef.value?.hasAcmgEvidence(item) === true
const cohortDataTableRef = ref<InstanceType<typeof CohortDataTable> | null>(null)

// Export state
const exporting = ref(false)
const snackbar = ref({
  visible: false,
  message: '',
  color: 'success' as 'success' | 'warning' | 'error',
  timeout: 3000,
  actionText: null as string | null,
  actionCallback: null as (() => void) | null
})

const exportToExcel = async (format?: 'csv' | 'xlsx'): Promise<void> => {
  if (!api) {
    logService.warn('API not available - running outside Electron', 'cohort')
    return
  }

  const reason = await getCohortExportBlockReason()
  if (reason !== null) {
    logService.warn(reason, 'backend-capabilities')
    snackbar.value = {
      visible: true,
      message: reason,
      color: 'error',
      timeout: -1,
      actionText: null,
      actionCallback: null
    }
    return
  }

  exporting.value = true
  try {
    // Same filter params as the table query, so the file matches the table (#485)
    const plainParams = stripVueProxies({
      ...buildCohortQueryParams(),
      genome_build: genomeBuild.value || undefined,
      variant_type: selectedVariantType.value || undefined
    })
    const result = unwrapIpcResult(await api.export.cohort(plainParams, { format }))

    if (result !== null && result !== undefined && result.success === true) {
      snackbar.value = {
        visible: true,
        ...exportNotice(result),
        actionText: useCapabilityStore().canUse('revealInFolder') ? 'Open folder' : null,
        actionCallback: () => {
          if (result.filePath != null && result.filePath !== '')
            void api.export.revealInFolder(result.filePath)
        }
      }
    } else if (result?.cancelled !== true && result?.error != null && result.error !== '') {
      snackbar.value = {
        visible: true,
        message: `Export failed: ${result.error}`,
        color: 'error',
        timeout: -1,
        actionText: null,
        actionCallback: null
      }
    }
  } catch (error) {
    const message = isIpcError(error) ? (error.userMessage ?? error.message) : formatError(error)
    snackbar.value = {
      visible: true,
      message: `Export failed: ${message}`,
      color: 'error',
      timeout: -1,
      actionText: null,
      actionCallback: null
    }
  } finally {
    exporting.value = false
  }
}

// Annotation actions passed to AnnotationDialogs
const annotationActions = {
  // Per-case stubs (not used in cohort mode, but required by interface)
  getAcmgEvidence: getGlobalAcmgEvidence,
  toggleStar: async () => false,
  setAcmgClassification: async () => false,
  setAcmgClassificationWithEvidence: async () => false,
  upsertPerCaseComment: async () => false,
  // Shared
  upsertGlobalComment,
  getAnnotations,
  getGlobalComment,
  getPerCaseComment: () => null,
  // Global methods
  toggleGlobalStar,
  setGlobalAcmgClassification,
  setGlobalAcmgClassificationWithEvidence,
  getGlobalAcmgEvidence
}

const handleFilterChange = () => {
  if (import.meta.env.DEV) {
    if (activeFlowTraceId !== null) traceEnd(activeFlowTraceId, activeFlowBudget)
    activeFlowTraceId = traceStart('cohort-filter-apply')
    activeFlowBudget = 'FILTER_APPLY'
  }
  void reloadIfFiltersChanged()
}

const handleClearAll = async () => {
  if (import.meta.env.DEV) {
    if (activeFlowTraceId !== null) traceEnd(activeFlowTraceId, activeFlowBudget)
    activeFlowTraceId = traceStart('cohort-filter-apply')
    activeFlowBudget = 'FILTER_APPLY'
  }
  clearAllFilters()
  cohortDataTableRef.value?.clearAllColumnFilters()
  cohortColumnFilters.value = undefined // don't wait for the debounced echo
  resetSort()
  await reloadIfFiltersChanged() // later echoes see the same key: one query per Clear
}

const handleClearFilter = async (filterId: string) => {
  clearFilter(filterId)
  await reloadIfFiltersChanged()
}

const handleRowClick = (variant: CohortVariant) => {
  selectedVariantKey.value = variant.variant_key
  emit('row-click', variant)
}

const { debouncedFn: debouncedColumnFilterReload } = useDebounce(reloadIfFiltersChanged, 300)

const handleColumnFiltersChange = (newFilters: ColumnFiltersParam | undefined): void => {
  cohortColumnFilters.value = newFilters
  debouncedColumnFilterReload()
}

const handleClearColumnFilter = (columnKey: string): void => {
  cohortDataTableRef.value?.clearColumnFilter(columnKey)
}

const handleClearColumnFilters = (): void => {
  cohortDataTableRef.value?.clearAllColumnFilters()
}

const handleRetry = async () => {
  error.value = null
  await refetchFromFirstPage()
}

const handleAnnotationChanged = (): void => {
  if (!isWebRuntime() || !hasAnnotationBackedFilters.value) return
  void requestReload()
}

// Delegate annotation events to AnnotationDialogs
const handleStarToggle = (item: CohortVariant) => {
  annotationDialogsRef.value?.handleStarToggle(item)
}

const handleAcmgSelect = (payload: {
  item: CohortVariant
  classification: AcmgClassification | null
}) => {
  annotationDialogsRef.value?.handleQuickAcmgSelect(payload.item, payload.classification)
}

const handleAcmgEvidenceClick = (item: CohortVariant) => {
  annotationDialogsRef.value?.openAcmgEvidenceDialog(item)
}

const handleCommentClick = (item: CohortVariant) => {
  annotationDialogsRef.value?.openCommentDialog(item)
}

const handleExport = (format?: 'csv' | 'xlsx') => {
  void exportToExcel(format)
}

const handleNavigateToCase = (payload: { caseId: number; item: CohortVariant }) => {
  const v = payload.item
  const identity = { chr: v.chr, pos: v.pos, ref: v.ref, alt: v.alt, variantType: v.variant_type }
  emit('navigate-to-case', { caseId: payload.caseId, ...identity })
}

// Hydrate annotations for the visible rows (page-change guarded, debounced)
const { hydrate: hydrateAnnotations } = useCohortAnnotationLoader()
watch(variants, (newVariants) => {
  if (!isActive.value) return
  hydrateAnnotations(newVariants)
  // End flow trace when new data arrives (primary visual update)
  if (import.meta.env.DEV && activeFlowTraceId !== null) {
    traceEnd(activeFlowTraceId, activeFlowBudget)
    activeFlowTraceId = null
  }
})

// The summary was rebuilt: refresh the table and the metadata.
watch(summaryStale, (stale, wasStale) => {
  if (stale !== false || wasStale !== true) return
  void requestReload()
  invalidateCarriers()
  void fetchSupportedCohortColumnMeta()
})

// Fetch column metadata on mount. Table data itself loads via v-data-table-server's
// immediate update:options event, so we only need the meta here.
onMounted(() => {
  void fetchSupportedCohortColumnMeta()
})

onUnmounted(() => {
  cleanupListeners()
})

onActivated(() => {
  activate()
  hydrateAnnotations(variants.value)
})

onDeactivated(() => {
  deactivate()
})

// Expose refresh method — single entry point for all data loading
const refresh = async () => {
  await Promise.all([fetchSupportedCohortColumnMeta(), refetchFromFirstPage()])
  // The case set may have changed: cached carrier lists can name deleted cases.
  invalidateCarriers()
}
// Protein view: every carrier row of a gene under the active filters, build
// and variant type (the free-text search is a navigation aid, not a filter).
// ponytail: one page of the top rows by carriers; the total says when it is cut.
const queryGeneCarriers = async (gene: string): Promise<GeneCarriers> => {
  const page = await queryPage({
    ...buildCohortQueryParams(),
    search_term: undefined,
    gene_symbol: gene,
    limit: COHORT_CARRIER_LIMIT,
    sort_order: 'desc',
    _count_needed: true
  })
  return { rows: page.data, total: page.total_count }
}

defineExpose({ refresh, softRefresh, filterBar: cohortFilterBarRef, queryGeneCarriers })
</script>

<style scoped>
/* CohortTable fills remaining height in flex parent.
   height: 100% is needed because the parent v-tabs-window-item is display: block,
   so flex: 1 alone has no effect. */
.cohort-table-container {
  display: flex;
  flex-direction: column;
  flex: 1;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

/* Prevent alerts/indicators from growing — only the data table gets the
   remaining flex space. Vuetify sets `.v-alert { flex: 1 1 }`, so the grow
   factor must be reset too or the error banner fills the whole column. */
.cohort-table-container > .v-alert,
.cohort-table-container > .cohort-rebuild-notice {
  flex: 0 0 auto;
}
</style>
