<template>
  <v-card variant="outlined" class="mb-2">
    <v-card-title class="text-subtitle-1 pb-1">{{ label }}</v-card-title>
    <v-card-text class="pt-1">
      <!-- Saved cohort group quick-pick -->
      <v-select
        v-model="selectedCohort"
        label="Load from cohort group"
        :items="cohortGroups"
        item-title="name"
        item-value="id"
        density="compact"
        variant="outlined"
        hide-details
        clearable
        class="mb-2"
        @update:model-value="handleCohortSelect"
      />

      <v-row dense>
        <v-col cols="6">
          <v-select
            v-model="statusFilter"
            label="Affected status"
            :items="['Any', 'Affected', 'Unaffected']"
            density="compact"
            variant="outlined"
            hide-details
            @update:model-value="applyFilters"
          />
        </v-col>
        <v-col cols="6">
          <v-select
            v-model="sexFilter"
            label="Sex"
            :items="['Any', 'Male', 'Female']"
            density="compact"
            variant="outlined"
            hide-details
            @update:model-value="applyFilters"
          />
        </v-col>
      </v-row>

      <!-- Case list with checkboxes -->
      <div v-if="filteredCases.length > 0" class="mt-2">
        <div class="d-flex align-center mb-1">
          <v-checkbox
            :model-value="allSelected"
            :indeterminate="someSelected && !allSelected"
            density="compact"
            hide-details
            label="Select all"
            class="mt-0"
            @update:model-value="toggleAll"
          />
          <v-spacer />
          <v-chip size="small" color="primary" variant="tonal">
            {{ selectedIds.length }} / {{ filteredCases.length }} cases
          </v-chip>
        </div>
        <!-- Only the visible rows are mounted: a database can hold thousands of cases. -->
        <v-virtual-scroll
          :items="filteredCases"
          :item-height="CASE_ROW_HEIGHT"
          :height="Math.min(filteredCases.length * CASE_ROW_HEIGHT + 8, 200)"
          class="bg-grey-lighten-3 rounded pa-1"
        >
          <template #default="{ item: c }">
            <v-checkbox
              :key="c.id"
              :model-value="selectedSet.has(c.id)"
              :label="`${c.name} ${c.status ? '(' + c.status + ')' : ''}`"
              density="compact"
              hide-details
              class="mt-0"
              @update:model-value="toggleCase(c.id, $event as boolean)"
            />
          </template>
        </v-virtual-scroll>
      </div>
      <v-alert v-else-if="!loading" type="info" variant="tonal" density="compact" class="mt-2">
        No cases match the current filters
      </v-alert>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'

/** Height of a compact checkbox row. */
const CASE_ROW_HEIGHT = 40

interface CaseInfo {
  id: number
  name: string
  status: string | null
  sex: string | null
  cohortIds: number[]
}

interface CohortGroup {
  id: number
  name: string
}

const props = defineProps<{
  modelValue: number[]
  label: string
  allCases: CaseInfo[]
  cohortGroups: CohortGroup[]
}>()

const emit = defineEmits<{
  'update:modelValue': [ids: number[]]
}>()

const selectedCohort = ref<number | null>(null)
const statusFilter = ref('Any')
const sexFilter = ref('Any')
const loading = ref(false)

// Its group was deleted: no longer a filter.
watch(
  () => props.cohortGroups,
  (groups) => {
    if (!groups.some((g) => g.id === selectedCohort.value)) selectedCohort.value = null
  }
)

const selectedIds = computed(() => props.modelValue)
const selectedSet = computed(() => new Set(props.modelValue))

const filteredCases = computed(() => {
  return props.allCases.filter((c) => {
    if (statusFilter.value !== 'Any') {
      const expected = statusFilter.value.toLowerCase()
      if (c.status !== expected) return false
    }
    if (sexFilter.value !== 'Any') {
      const expected = sexFilter.value.toLowerCase()
      if (c.sex !== expected) return false
    }
    if (selectedCohort.value !== null) {
      if (!c.cohortIds.includes(selectedCohort.value)) return false
    }
    return true
  })
})

const allSelected = computed(
  () =>
    filteredCases.value.length > 0 && filteredCases.value.every((c) => selectedSet.value.has(c.id))
)
const someSelected = computed(() => filteredCases.value.some((c) => selectedSet.value.has(c.id)))

function toggleCase(id: number, selected: boolean): void {
  const current = [...selectedIds.value]
  if (selected) {
    if (!current.includes(id)) current.push(id)
  } else {
    const idx = current.indexOf(id)
    if (idx >= 0) current.splice(idx, 1)
  }
  emit('update:modelValue', current)
}

function toggleAll(selectAll: unknown): void {
  if (selectAll !== null && selectAll !== undefined && selectAll !== false) {
    const ids = new Set(selectedIds.value)
    for (const c of filteredCases.value) ids.add(c.id)
    emit('update:modelValue', [...ids])
  } else {
    const filteredIds = new Set(filteredCases.value.map((c) => c.id))
    emit(
      'update:modelValue',
      selectedIds.value.filter((id) => !filteredIds.has(id))
    )
  }
}

function handleCohortSelect(): void {
  applyFilters()
}

function applyFilters(): void {
  // Auto-select all matching cases when filters change
  const ids = filteredCases.value.map((c) => c.id)
  emit('update:modelValue', ids)
}
</script>
