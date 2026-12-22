<template>
  <!-- Sticky below the sidebar toolbar (AppSidebar.vue) while the case list scrolls. -->
  <div class="case-list-controls px-2 pt-2 pb-1">
    <v-text-field
      v-model="searchTerm"
      :prepend-inner-icon="mdiMagnify"
      placeholder="Search cases..."
      density="compact"
      hide-details
      clearable
      class="mb-1"
    />
    <v-select
      v-model="selectedCohortIds"
      :items="cohortGroupsCache"
      item-title="name"
      item-value="id"
      :prepend-inner-icon="mdiAccountGroup"
      label="Cohort"
      density="compact"
      hide-details
      clearable
      multiple
      chips
      closable-chips
      class="mb-1"
    />
    <v-autocomplete
      v-model="selectedHpoIds"
      :items="availableHpoTerms"
      item-title="label"
      item-value="hpo_id"
      :prepend-inner-icon="mdiHuman"
      label="HPO"
      density="compact"
      hide-details
      clearable
      multiple
      chips
      closable-chips
      auto-select-first
    />
  </div>

  <v-infinite-scroll :key="scrollKey" :empty-text="emptyText" @load="onLoad">
    <!-- Empty state (shown when no cases after first load completes) -->
    <template v-if="cases.length === 0 && !loading" #empty>
      <v-list-item>
        <v-list-item-title class="text-muted text-center py-4">
          <template v-if="hasActiveFilters">
            <v-icon class="mb-1" :icon="mdiFilterOff" />
            <div>No matching cases</div>
          </template>
          <template v-else>
            <v-icon class="mb-1" :icon="mdiFolderOpenOutline" />
            <div>No cases yet</div>
            <div class="text-body-small mt-1">Click + to import</div>
          </template>
        </v-list-item-title>
      </v-list-item>
    </template>

    <v-skeleton-loader
      v-if="loading && cases.length === 0"
      type="list-item-two-line@8"
      class="case-list-skeleton"
    />

    <v-list
      v-if="cases.length > 0"
      v-model:selected="selected"
      density="compact"
      selectable
      aria-label="Cases"
      select-strategy="single-leaf"
    >
      <!-- Case items -->
      <v-list-item
        v-for="caseItem in cases"
        :key="caseItem.id"
        :value="caseItem.id"
        :class="{ 'multi-selected': isMultiSelected(caseItem.id) }"
        color="primary"
        @click="handleCaseClick($event, caseItem)"
        @contextmenu.prevent="handleContextMenu($event, caseItem)"
        @keydown="handleContextMenuKey($event, caseItem)"
      >
        <template #prepend>
          <!-- Multi-select checkbox when in multi-select mode -->
          <v-icon
            v-if="isMultiSelectMode"
            :icon="isMultiSelected(caseItem.id) ? mdiCheckboxMarked : mdiCheckboxBlankOutline"
            :color="isMultiSelected(caseItem.id) ? 'primary' : 'grey'"
            size="small"
            class="mr-2"
          />
          <!-- Status + sex icons when not in multi-select mode -->
          <CaseStatusIcons
            v-else
            :status="caseStatus(caseItem)"
            :sex="caseSex(caseItem)"
            class="mr-2"
          />
        </template>

        <v-list-item-title>{{ caseItem.name }}</v-list-item-title>
        <v-list-item-subtitle>
          {{ caseItem.variant_count.toLocaleString() }} variants •
          <span :data-tooltip="formatFullDate(caseItem.created_at)" data-tooltip-location="top">{{
            formatDate(caseItem.created_at)
          }}</span>
        </v-list-item-subtitle>

        <!-- Cohort chips (show max 3, then +N more) -->
        <template #append>
          <div class="d-flex ga-1">
            <v-chip
              v-for="name in caseItem.cohort_names.slice(0, 3)"
              :key="name"
              :color="getCohortColor(name)"
              size="x-small"
              label
            >
              {{ name }}
            </v-chip>
            <v-chip v-if="caseItem.cohort_names.length > 3" size="x-small" color="grey" label>
              +{{ caseItem.cohort_names.length - 3 }}
            </v-chip>
          </div>
        </template>
      </v-list-item>
    </v-list>
  </v-infinite-scroll>

  <CaseContextMenu
    ref="contextMenuRef"
    :multi-select-mode="isMultiSelectMode"
    :selected-count="multiSelectedCount"
    :can-delete="canWrite"
    @edit="handleEdit"
    @delete="handleDelete"
    @delete-selected="handleDeleteSelected"
    @clear-selection="clearMultiSelect"
  />

  <DeleteCaseDialog ref="dialogRef" />
  <AppSnackbar ref="snackbarRef" />
</template>

<script setup lang="ts">
import { ref, computed, watch, shallowRef, markRaw } from 'vue'
import type { CaseWithCohorts, CaseSex, AffectedStatus } from '../../../shared/types/api'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { refreshNewestRows } from '../utils/refreshNewestRows'

const VALID_AFFECTED: Set<string> = new Set(['affected', 'unaffected', 'unknown'])
const VALID_SEX: Set<string> = new Set(['unknown', 'male', 'female', 'other'])

function toAffectedStatus(value: string | null | undefined): AffectedStatus {
  return value != null && VALID_AFFECTED.has(value) ? (value as AffectedStatus) : 'unknown'
}

function toCaseSex(value: string | null | undefined): CaseSex {
  return value != null && VALID_SEX.has(value) ? (value as CaseSex) : 'unknown'
}
import { useCaseMetadata, getCohortColor } from '../composables/useCaseMetadata'
import { useCaseDeletion } from '../composables/useCaseDeletion'
import { useDebounce } from '../composables/useDebounce'
import { useApiService } from '../composables/useApiService'
import { getCurrentUnsupportedReason } from '../utils/backend-capabilities'
import CaseStatusIcons from './CaseStatusIcons.vue'
import CaseContextMenu from './CaseContextMenu.vue'
import DeleteCaseDialog from './DeleteCaseDialog.vue'
import AppSnackbar from './AppSnackbar.vue'
import {
  mdiAccountGroup,
  mdiCheckboxBlankOutline,
  mdiCheckboxMarked,
  mdiFilterOff,
  mdiFolderOpenOutline,
  mdiHuman,
  mdiMagnify
} from '@mdi/js'
import { usePermissions } from '../composables/usePermissions'
const { canWrite } = usePermissions()

const PAGE_SIZE = 50

const emit = defineEmits<{
  'case-selected': [caseId: number, caseName: string, variantCount: number, createdAt: number]
  'case-deleted': [caseId: number]
  'deletion-settled': []
  'cases-loaded': [count: number]
  'cases-load-failed': []
  'edit-case': [caseId: number, caseName: string, variantCount: number, createdAt: number]
}>()

const cases = shallowRef<CaseWithCohorts[]>([])
const loading = ref(false)
const searchTerm = ref('')
const selectedCohortIds = ref<number[]>([])
const selectedHpoIds = ref<string[]>([])
const selected = ref<number[]>([])
const contextMenuCase = ref<CaseWithCohorts | null>(null)
const contextMenuRef = ref<InstanceType<typeof CaseContextMenu> | null>(null)
const { api } = useApiService()

const currentOffset = ref(0)
const totalCaseCount = ref(0)
const scrollKey = ref(0)
let generation = 0

const multiSelected = ref<Set<number>>(new Set())
const isMultiSelectMode = computed(() => multiSelected.value.size > 0)
const multiSelectedCount = computed(() => multiSelected.value.size)
const isMultiSelected = (id: number): boolean => multiSelected.value.has(id)

// Load cohort groups for filter dropdown + reactive metadata for sidebar icons
const { loadCohortGroups, cohortGroupsCache, metadataCache } = useCaseMetadata()
const { deleteCase, deleteCases } = useCaseDeletion()

// Reactive status/sex that prefer metadata cache over stale query data
function caseStatus(caseItem: CaseWithCohorts): AffectedStatus {
  const cached = metadataCache.value.get(caseItem.id)
  return toAffectedStatus(cached?.metadata?.affected_status ?? caseItem.affected_status)
}
function caseSex(caseItem: CaseWithCohorts): CaseSex {
  const cached = metadataCache.value.get(caseItem.id)
  return toCaseSex(cached?.metadata?.sex ?? caseItem.sex)
}

const dialogRef = ref<InstanceType<typeof DeleteCaseDialog> | null>(null)
const snackbarRef = ref<InstanceType<typeof AppSnackbar> | null>(null)

// Available HPO terms for filter autocomplete
const availableHpoTerms = ref<Array<{ hpo_id: string; label: string }>>([])

// Load distinct HPO terms assigned across all cases
async function loadHpoTerms(): Promise<void> {
  if (!api) return
  try {
    const terms = unwrapIpcResult(await api.caseMetadata.distinctHpoTerms())
    availableHpoTerms.value = terms.map((t) => ({
      hpo_id: t.hpo_id,
      label: `${t.hpo_label} (${t.hpo_id})`
    }))
  } catch (e) {
    logService.warn('Failed to load HPO terms: ' + formatError(e), 'case-list')
    availableHpoTerms.value = []
  }
}

// Whether any filter is active (for empty-state messaging)
const hasActiveFilters = computed(
  () => !!searchTerm.value || selectedCohortIds.value.length > 0 || selectedHpoIds.value.length > 0
)

const emptyText = computed(() => {
  if (cases.value.length === 0) return ''
  return 'All cases loaded'
})

// One page of the list under the current search and filters, newest first
const fetchCasePage = async (offset: number) =>
  unwrapIpcResult(
    await api!.cases.query({
      limit: PAGE_SIZE,
      offset,
      search_term: searchTerm.value || undefined,
      cohort_ids: selectedCohortIds.value.length > 0 ? [...selectedCohortIds.value] : undefined,
      hpo_ids: selectedHpoIds.value.length > 0 ? [...selectedHpoIds.value] : undefined,
      sort_by: 'created_at',
      sort_order: 'desc',
      _count_needed: offset === 0
    })
  )

// Infinite scroll load handler
const onLoad = async ({
  done
}: {
  side: string
  done: (status: 'ok' | 'empty' | 'error') => void
}): Promise<void> => {
  if (!api) {
    done('empty')
    return
  }
  const gen = generation
  loading.value = true
  try {
    const result = await fetchCasePage(currentOffset.value)
    if (gen !== generation) return
    cases.value = markRaw([...cases.value, ...result.data])
    if (currentOffset.value === 0) {
      totalCaseCount.value = result.total_count
      emit('cases-loaded', result.total_count)
    }
    currentOffset.value += result.data.length
    done(result.data.length < PAGE_SIZE ? 'empty' : 'ok')
  } catch (e) {
    if (gen !== generation) return
    logService.error('Failed to load cases page: ' + formatError(e), 'case-list')
    if (currentOffset.value === 0) emit('cases-load-failed')
    done('error')
  } finally {
    if (gen === generation) loading.value = false
  }
}

// Reset list (search/filter change, import, database switch). The multi-selection
// goes with it: "Delete selected" must never reach a case the user cannot see.
const resetList = (): void => {
  generation++
  multiSelected.value = new Set()
  cases.value = markRaw([])
  currentOffset.value = 0
  scrollKey.value++
}

const { debouncedFn: debouncedReset } = useDebounce(resetList, 300)

watch(searchTerm, debouncedReset)
watch(selectedCohortIds, resetList)
watch(selectedHpoIds, resetList)

// Format date as relative time ("2 days ago") with full date on hover
const formatDate = (timestamp: number): string => {
  const now = Date.now()
  const diff = now - timestamp
  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  const weeks = Math.floor(days / 7)

  if (seconds < 60) return 'Just now'
  if (minutes < 60) return `${minutes}m ago`
  if (hours < 24) return `${hours}h ago`
  if (days < 7) return `${days}d ago`
  if (weeks < 4) return `${weeks}w ago`

  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  }).format(new Date(timestamp))
}

const formatFullDate = (timestamp: number): string => {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(new Date(timestamp))
}

// Watch selection changes and emit
watch(selected, (newSelection) => {
  if (newSelection.length > 0) {
    const selectedCase = cases.value.find((c) => c.id === newSelection[0])
    emit(
      'case-selected',
      newSelection[0],
      selectedCase?.name ?? '',
      selectedCase?.variant_count ?? 0,
      selectedCase?.created_at ?? 0
    )
  }
})

// Click handler for Ctrl+click multi-select
const handleCaseClick = (event: MouseEvent | KeyboardEvent, caseItem: CaseWithCohorts): void => {
  if (event.ctrlKey || event.metaKey) {
    // Toggle multi-select
    event.preventDefault()
    event.stopPropagation()
    const newSet = new Set(multiSelected.value)
    if (newSet.has(caseItem.id)) {
      newSet.delete(caseItem.id)
    } else {
      newSet.add(caseItem.id)
    }
    multiSelected.value = newSet
  } else {
    // Clear multi-select on regular click
    if (multiSelected.value.size > 0) {
      multiSelected.value = new Set()
    }
    // Let v-list handle single selection via v-model:selected
  }
}

// Clear multi-select helper
const clearMultiSelect = (): void => {
  contextMenuRef.value?.close()
  multiSelected.value = new Set()
}

// Context menu handlers
const handleContextMenu = (event: MouseEvent, caseItem: CaseWithCohorts): void => {
  contextMenuCase.value = caseItem
  contextMenuRef.value?.open(event)
}

// Shift+F10 / ContextMenu key opens the same menu anchored at the focused item.
const handleContextMenuKey = (event: KeyboardEvent, caseItem: CaseWithCohorts): void => {
  if (contextMenuRef.value?.openFromKeyboard(event) === true) contextMenuCase.value = caseItem
}

const handleEdit = (): void => {
  contextMenuRef.value?.close()
  if (contextMenuCase.value == null) return
  const c = contextMenuCase.value
  emit('edit-case', c.id, c.name, c.variant_count, c.created_at)
}

const handleDelete = async (): Promise<void> => {
  contextMenuRef.value?.close()

  if (contextMenuCase.value === null || contextMenuCase.value === undefined) return

  const reason = await getCurrentUnsupportedReason('cases.deleteOne')
  if (reason !== null) {
    logService.warn(reason, 'backend-capabilities')
    snackbarRef.value?.show(reason)
    return
  }

  const caseToDelete = contextMenuCase.value
  const confirmed = await dialogRef.value?.show(caseToDelete.name, caseToDelete.variant_count)
  if (confirmed !== true) return

  // ── Optimistic UI update ──
  // The delete runs in a main-process worker (cases-logic.ts#deleteSingleCase);
  // awaiting it kept the case visible (and clickable) for seconds. Remove it
  // from the list now, fire the IPC async, and re-insert it with an error
  // snackbar on failure.
  const deleteGen = generation
  const { id: deletedId, name: deletedName } = caseToDelete
  const priorIndex = cases.value.findIndex((c) => c.id === deletedId)
  const priorSnapshot = priorIndex >= 0 ? cases.value[priorIndex] : null

  // Remove from the visible list + clear any stale selection state.
  const priorListLength = cases.value.length
  const priorTotalCount = totalCaseCount.value
  cases.value = markRaw(cases.value.filter((c) => c.id !== deletedId))
  const removedCount = priorListLength - cases.value.length
  if (totalCaseCount.value > 0) totalCaseCount.value -= 1
  const totalDelta = priorTotalCount - totalCaseCount.value
  // Keep offset-based pagination in sync with the removed rows, floored at 0.
  if (removedCount > 0) currentOffset.value = Math.max(0, currentOffset.value - removedCount)
  if (selected.value.includes(deletedId) === true) selected.value = []
  if (multiSelected.value.has(deletedId)) {
    const newSet = new Set(multiSelected.value)
    newSet.delete(deletedId)
    multiSelected.value = newSet
  }

  emit('case-deleted', deletedId)
  snackbarRef.value?.show(`Deleting "${deletedName}"…`)

  deleteCase(deletedId)
    .then(() => {
      snackbarRef.value?.show(`Deleted "${deletedName}"`)
    })
    .catch((error) => {
      logService.error(`Failed to delete case ${deletedId}: ${formatError(error)}`, 'case-list')
      // Roll back only if the list has not been reset (DB switch / filter change).
      if (deleteGen === generation && priorSnapshot !== null) {
        const next = [...cases.value]
        next.splice(Math.min(priorIndex, next.length), 0, priorSnapshot)
        cases.value = markRaw(next)
        totalCaseCount.value += totalDelta
        if (removedCount > 0) currentOffset.value += removedCount
      }
      snackbarRef.value?.show(`Failed to delete "${deletedName}": ${formatError(error)}`)
    })
    .finally(() => emit('deletion-settled'))
}

const handleDeleteSelected = async (): Promise<void> => {
  contextMenuRef.value?.close()

  const ids = Array.from(multiSelected.value)
  if (ids.length === 0) return

  const reason = await getCurrentUnsupportedReason('cases.deleteMany')
  if (reason !== null) {
    logService.warn(reason, 'backend-capabilities')
    snackbarRef.value?.show(reason)
    return
  }

  // Calculate total variant count for confirmation
  const totalVariants = ids.reduce((sum, id) => {
    const caseItem = cases.value.find((c) => c.id === id)
    return sum + (caseItem?.variant_count ?? 0)
  }, 0)

  const deleteGen = generation
  const confirmed = await dialogRef.value?.showBatch(ids.length, totalVariants)
  if (confirmed !== true) return
  if (deleteGen !== generation) {
    snackbarRef.value?.show('The case list has changed. Nothing was deleted.', 'error')
    return
  }

  // ── Optimistic UI update (same rationale as handleDelete above) ──
  const idSet = new Set(ids)
  const priorSnapshots = cases.value.filter((c) => idSet.has(c.id))
  const priorTotalCount = totalCaseCount.value
  cases.value = markRaw(cases.value.filter((c) => !idSet.has(c.id)))
  // Decrement the pagination offset by the number of rows actually removed
  // from `cases.value` so offset-based page fetches don't skip server rows
  // on the next scroll load. Using `priorSnapshots.length` (not `ids.length`)
  // covers the case where some requested ids weren't in the loaded window.
  if (priorSnapshots.length > 0) {
    currentOffset.value = Math.max(0, currentOffset.value - priorSnapshots.length)
  }
  if (totalCaseCount.value > 0) {
    totalCaseCount.value = Math.max(0, totalCaseCount.value - ids.length)
  }
  const totalDelta = priorTotalCount - totalCaseCount.value

  // Clear single selection if it was part of the batch
  if (selected.value.length > 0 && ids.includes(selected.value[0])) {
    selected.value = []
  }
  multiSelected.value = new Set()

  // Emit so the parent clears routing state for any currently-selected case.
  ids.forEach((id) => emit('case-deleted', id))
  snackbarRef.value?.show(`Deleting ${ids.length} ${ids.length === 1 ? 'case' : 'cases'}…`)

  deleteCases(ids)
    .then((deleted) => {
      snackbarRef.value?.show(`Deleted ${deleted} ${deleted === 1 ? 'case' : 'cases'}`)
    })
    .catch((error) => {
      logService.error(
        `Failed to delete cases [${ids.join(', ')}]: ${formatError(error)}`,
        'case-list'
      )
      // Roll back only if the list has not been reset (DB switch / filter change).
      if (deleteGen === generation && priorSnapshots.length > 0) {
        cases.value = markRaw([...priorSnapshots, ...cases.value])
        totalCaseCount.value += totalDelta
        currentOffset.value += priorSnapshots.length
      }
      snackbarRef.value?.show(`Failed to delete cases: ${formatError(error)}`)
    })
    .finally(() => emit('deletion-settled'))
}

// Expose methods for parent to call after import/delete/db-switch
const refreshCases = async (): Promise<void> => {
  await Promise.all([loadCohortGroups(), loadHpoTerms()])
  resetList()
}

// Cases were added while the list is on screen (a batch import is running):
// merge every newly visible case in place (however many finished since the
// last refresh), keeping the scroll position and loaded rows.
const softRefreshCases = async (): Promise<void> => {
  // A page load or a reset in progress already brings current rows.
  if (!api || loading.value) return
  const generation = scrollKey.value
  try {
    const result = await refreshNewestRows({
      existing: cases.value,
      previousTotal: totalCaseCount.value,
      pageSize: PAGE_SIZE,
      fetchPage: fetchCasePage
    })
    if (generation !== scrollKey.value || loading.value) return
    cases.value = markRaw(result.rows)
    const listed = new Set(result.rows.map((row) => row.id))
    multiSelected.value = new Set([...multiSelected.value].filter((id) => listed.has(id)))
    currentOffset.value = cases.value.length
    totalCaseCount.value = result.total
    emit('cases-loaded', result.total)
  } catch (e) {
    logService.warn('Failed to refresh cases: ' + formatError(e), 'case-list')
  }
}

/** Highlight a case; false when it already is (then nothing is re-emitted). */
const selectCase = (caseId: number | null): boolean => {
  if ((selected.value[0] ?? null) === caseId) return false
  selected.value = caseId === null ? [] : [caseId]
  return true
}

defineExpose({ refreshCases, softRefreshCases, selectCase, cases })

// Load filter dropdown data on mount
loadCohortGroups()
loadHpoTerms()
</script>

<style scoped>
.multi-selected {
  background-color: color-mix(in srgb, rgb(var(--v-theme-primary)) 12%, transparent) !important;
}

:deep(.v-list-item--active) {
  background-color: color-mix(in srgb, rgb(var(--v-theme-primary)) 12%, transparent) !important;
  border-radius: 6px;
}

:deep(.v-list-item--active .v-list-item-title) {
  font-weight: 600;
}
</style>
