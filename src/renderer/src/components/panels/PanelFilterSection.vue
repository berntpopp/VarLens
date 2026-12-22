<template>
  <div>
    <!-- Active panel chips -->
    <div v-if="activePanelItems.length > 0" class="d-flex flex-wrap ga-1 mb-2">
      <v-chip
        v-for="panel in activePanelItems"
        :key="panel.id"
        size="small"
        closable
        label
        color="primary"
        variant="flat"
        @click:close="removePanel(panel.id)"
      >
        {{ panel.name }}
        <span class="text-caption ml-1">({{ panel.gene_count }})</span>
      </v-chip>
    </div>
    <!-- Ids the list cannot name stay visible and removable, never hidden -->
    <div v-if="unknownPanelIds.length > 0" class="d-flex flex-wrap ga-1 mb-2">
      <v-chip
        v-for="id in unknownPanelIds"
        :key="id"
        size="small"
        closable
        label
        color="warning"
        variant="flat"
        data-testid="unknown-panel-chip"
        @click:close="removePanel(id)"
      >
        Panel {{ id }} (not available)
      </v-chip>
    </div>

    <!-- Add panel dropdown -->
    <v-select
      v-model="selectedPanelToAdd"
      :items="panelSelectItems"
      item-title="title"
      item-value="id"
      density="compact"
      variant="outlined"
      hide-details
      placeholder="Add panel..."
      :loading="panelLoading"
      clearable
      class="mb-2"
      @update:model-value="onPanelSelected"
    />

    <!-- Padding control -->
    <div class="text-body-small text-medium-emphasis mb-1">Padding</div>
    <v-chip-group v-model="selectedPaddingIndex" mandatory>
      <v-chip
        v-for="opt in paddingOptions"
        :key="opt.value"
        size="small"
        label
        :color="paddingOptions[selectedPaddingIndex]?.value === opt.value ? 'primary' : undefined"
        :variant="paddingOptions[selectedPaddingIndex]?.value === opt.value ? 'flat' : 'outlined'"
      >
        {{ opt.label }}
      </v-chip>
    </v-chip-group>

    <!-- Manage panels link -->
    <v-btn
      variant="text"
      density="compact"
      size="small"
      color="primary"
      class="mt-1"
      @click="emit('openManager')"
    >
      Manage Panels
    </v-btn>
  </div>
</template>

<script setup lang="ts">
/**
 * PanelFilterSection - Panel selection UI for filter drawers
 *
 * Works with both the case-view FilterDrawer and CohortFilterDrawer
 * by accepting activePanelIds and panelPaddingBp as props with v-model.
 */
import { ref, computed, watch, onMounted } from 'vue'
import { usePanelFilter, type PanelOption } from '../../composables/usePanelFilter'

const props = defineProps<{
  activePanelIds: number[]
  panelPaddingBp: number
  refreshKey?: number
}>()

const emit = defineEmits<{
  'update:activePanelIds': [value: number[]]
  'update:panelPaddingBp': [value: number]
  openManager: []
}>()

// Load available panels (panels are global, not per-case)
const { availablePanels, loading: panelLoading, loadAvailablePanels } = usePanelFilter()

// Load panels when the component mounts (ensures Electron IPC is ready)
onMounted(() => {
  loadAvailablePanels()
})

// Reload panels when parent signals a change (e.g. after CRUD in PanelManagerDialog)
watch(
  () => props.refreshKey,
  () => {
    loadAvailablePanels()
  }
)

// Retry loading if panels are empty when expansion panel becomes visible
watch(
  () => props.activePanelIds,
  () => {
    if (availablePanels.value.length === 0) {
      loadAvailablePanels()
    }
  }
)

// Selected panel for the dropdown (transient, cleared after adding)
const selectedPanelToAdd = ref<number | null>(null)

// Padding options
const paddingOptions = [
  { label: '0', value: 0 },
  { label: '1kb', value: 1000 },
  { label: '5kb', value: 5000 },
  { label: '10kb', value: 10000 }
] as const

// Find the current padding index from prop
const selectedPaddingIndex = ref(
  Math.max(
    0,
    paddingOptions.findIndex((opt) => opt.value === props.panelPaddingBp)
  )
)

// Sync padding index -> emit
watch(selectedPaddingIndex, (idx) => {
  if (idx >= 0 && idx < paddingOptions.length) {
    emit('update:panelPaddingBp', paddingOptions[idx].value)
  }
})

// Sync prop -> index (when parent resets)
watch(
  () => props.panelPaddingBp,
  (newVal) => {
    const idx = paddingOptions.findIndex((opt) => opt.value === newVal)
    if (idx >= 0 && idx !== selectedPaddingIndex.value) {
      selectedPaddingIndex.value = idx
    }
  }
)

// Active panel items (resolved from IDs)
const activePanelItems = computed(() => {
  return props.activePanelIds
    .map((id) => availablePanels.value.find((p) => p.id === id))
    .filter((p): p is PanelOption => p !== undefined)
})

const unknownPanelIds = computed(() =>
  panelLoading.value
    ? []
    : props.activePanelIds.filter((id) => !availablePanels.value.some((p) => p.id === id))
)

// Available panels not yet active
const availableToAdd = computed(() => {
  const activeIds = new Set(props.activePanelIds)
  return availablePanels.value.filter((p) => !activeIds.has(p.id))
})

// Formatted items for the v-select (name + gene count in title)
const panelSelectItems = computed(() =>
  availableToAdd.value.map((p) => ({
    id: p.id,
    title: `${p.name} (${p.gene_count} genes)`
  }))
)

function onPanelSelected(panelId: number | null): void {
  if (panelId != null) {
    emit('update:activePanelIds', [...props.activePanelIds, panelId])
    selectedPanelToAdd.value = null
  }
}

function removePanel(panelId: number): void {
  emit(
    'update:activePanelIds',
    props.activePanelIds.filter((id) => id !== panelId)
  )
}
</script>
