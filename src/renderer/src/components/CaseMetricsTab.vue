<template>
  <div>
    <!-- Add metric form -->
    <v-card variant="outlined" class="mb-3">
      <!-- Emptied after the save: nothing typed meanwhile would be kept. -->
      <v-card-text class="pa-3" :inert="isSaving">
        <v-autocomplete
          v-model="selectedDefinition"
          :items="availableDefinitions"
          item-title="name"
          item-value="id"
          return-object
          label="Add a metric..."
          density="compact"
          variant="outlined"
          hide-details
          clearable
          class="mb-2"
          :no-data-text="
            searchQuery
              ? 'No matching metrics — press Enter to create custom'
              : 'Type to search metrics'
          "
          @update:search="searchQuery = $event"
          @keydown.enter="handleEnterOnSearch"
        >
          <template #item="{ internalItem, props: itemProps }">
            <v-list-item v-bind="itemProps">
              <template #subtitle>
                <span class="text-caption">
                  {{ (internalItem as unknown as AutocompleteItem).raw?.category ?? '' }}
                  <template v-if="(internalItem as unknown as AutocompleteItem).raw?.unit">
                    &middot; {{ (internalItem as unknown as AutocompleteItem).raw.unit }}
                  </template>
                </span>
              </template>
            </v-list-item>
          </template>
        </v-autocomplete>

        <!-- Value input (shown when metric selected) -->
        <template v-if="selectedDefinition">
          <div class="d-flex align-center ga-2">
            <!-- Numeric -->
            <DecimalField
              v-if="selectedDefinition.value_type === 'numeric'"
              v-model="numericInput"
              v-model:invalid="numericInvalid"
              :label="selectedDefinition.unit ? `Value (${selectedDefinition.unit})` : 'Value'"
              style="max-width: 200px"
            />

            <!-- Text -->
            <v-text-field
              v-if="selectedDefinition.value_type === 'text'"
              v-model="textInput"
              label="Value"
              density="compact"
              variant="outlined"
              hide-details
              style="max-width: 300px"
            />

            <!-- Date -->
            <v-text-field
              v-if="selectedDefinition.value_type === 'date'"
              v-model="dateInput"
              label="Value"
              type="date"
              density="compact"
              variant="outlined"
              hide-details
              style="max-width: 200px"
            />

            <v-btn
              color="primary"
              size="small"
              :disabled="!hasValidInput || addedMeanwhile !== undefined"
              :loading="isSaving"
              @click="handleSave"
            >
              Save
            </v-btn>
          </div>
          <CommentConflictNotice
            v-if="addedMeanwhile && !isSaving"
            :what="addedMeanwhile.name"
            :stored="formatMetricValue(addedMeanwhile)"
            @replace="handleSave"
            @keep="resetInput"
          />
        </template>
      </v-card-text>
    </v-card>

    <!-- Create custom metric dialog -->
    <v-dialog
      :model-value="showCreateDialog"
      max-width="400px"
      @update:model-value="mayCloseCreate() && (showCreateDialog = false)"
    >
      <v-card :inert="isCreating">
        <v-card-title>Create Custom Metric</v-card-title>
        <v-card-text>
          <v-text-field
            v-model="customName"
            label="Metric Name"
            density="compact"
            variant="outlined"
            class="mb-2"
          />
          <v-select
            v-model="customValueType"
            :items="['numeric', 'text', 'date']"
            label="Value Type"
            density="compact"
            variant="outlined"
            class="mb-2"
          />
          <v-text-field
            v-model="customUnit"
            label="Unit (optional)"
            density="compact"
            variant="outlined"
            class="mb-2"
          />
          <v-text-field
            v-model="customCategory"
            label="Category"
            density="compact"
            variant="outlined"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="showCreateDialog = false">Cancel</v-btn>
          <v-btn
            color="primary"
            :disabled="!customName.trim() || !customCategory.trim()"
            @click="handleCreateDefinition"
          >
            Create
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Loading state -->
    <div v-if="loading" class="d-flex justify-center py-4">
      <v-progress-circular indeterminate size="24" />
    </div>

    <!-- Metrics list grouped by category -->
    <template v-else>
      <div v-if="metrics.length === 0" class="text-center text-medium-emphasis py-4">
        No metrics recorded yet
      </div>

      <template v-for="(group, category) in metricsByCategory" :key="category">
        <div class="text-caption text-medium-emphasis text-uppercase mb-1 mt-3">
          {{ category }}
        </div>
        <v-table density="compact">
          <tbody>
            <tr v-for="metric in group" :key="metric.id">
              <td style="width: 50%">
                <span class="text-body-2">{{ metric.name }}</span>
              </td>
              <td>
                <span class="text-body-2 font-weight-medium">
                  {{ formatMetricValue(metric) }}
                </span>
                <span v-if="metric.unit" class="text-caption text-medium-emphasis ml-1">
                  {{ metric.unit }}
                </span>
              </td>
              <td style="width: 40px">
                <v-btn
                  aria-label="Delete metric"
                  :icon="mdiDeleteOutline"
                  size="x-small"
                  variant="text"
                  color="error"
                  @click="handleDelete(metric)"
                />
              </td>
            </tr>
          </tbody>
        </v-table>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import CommentConflictNotice from './CommentConflictNotice.vue'
import DecimalField from './filters/DecimalField.vue'
import { useCaseMetrics } from '../composables/useCaseMetrics'
import type { MetricDefinition, CaseMetricWithDefinition } from '../../../shared/types/api'

interface AutocompleteItem {
  raw: MetricDefinition
  title: string
  value: unknown
}
import { EMPTY_VALUE_PLACEHOLDER } from '../config/displayConfig'
import { mdiDeleteOutline } from '@mdi/js'
import { useDialogClose, useOpenForm } from '../composables/useDialogClose'
import { useSaveErrorSnack } from '../composables/useSaveErrorSnack'

const props = defineProps<{
  caseId: number
}>()

const {
  definitions,
  metrics,
  isLoading: loading,
  upsertMetric,
  deleteMetric,
  createDefinition
} = useCaseMetrics(() => props.caseId)
const reportSaveError = useSaveErrorSnack('metrics')

// Add metric form state
const selectedDefinition = ref<MetricDefinition | null>(null)
const searchQuery = ref('')
const numericInput = ref<number | null>(null)
const numericInvalid = ref(false)
const textInput = ref('')
const dateInput = ref('')
const isSaving = ref(false)

// Create custom metric dialog
const showCreateDialog = ref(false)
const isCreating = ref(false)
const customName = ref('')
const customValueType = ref<'numeric' | 'text' | 'date'>('numeric')
const customUnit = ref('')
const customCategory = ref('Custom')
/** The name is what was searched for. */
const searchedName = ref('')
const mayCloseCreate = useDialogClose({
  isSaving: () => isCreating.value,
  isDirty: () =>
    customName.value !== searchedName.value ||
    customUnit.value !== '' ||
    customCategory.value !== 'Custom'
})
useOpenForm({
  isSaving: () => isSaving.value,
  isDirty: () =>
    selectedDefinition.value !== null &&
    (numericInput.value !== null || textInput.value !== '' || dateInput.value !== '')
})

// Filter out already-assigned metric definitions
const assignedMetricIds = computed(() => new Set(metrics.value.map((m) => m.metric_id)))
const availableDefinitions = computed(() =>
  definitions.value.filter((d) => !assignedMetricIds.value.has(d.id))
)

const enteredValue = computed(() => {
  const type = selectedDefinition.value?.value_type
  if (type === 'numeric') return { numeric_value: numericInput.value }
  return type === 'text' ? { text_value: textInput.value.trim() } : { date_value: dateInput.value }
})

/** The chosen metric, when somebody else gave the case another value of it since. */
const addedMeanwhile = computed(() =>
  metrics.value.find(
    (metric) =>
      metric.metric_id === selectedDefinition.value?.id &&
      // The same value may be the user's own, from a save whose answer was lost.
      formatMetricValue(metric) !== String(Object.values(enteredValue.value)[0])
  )
)

// Group metrics by category for display
const metricsByCategory = computed(() => {
  const grouped: Record<string, CaseMetricWithDefinition[]> = {}
  for (const m of metrics.value) {
    const cat = m.metric_category
    if (grouped[cat] === undefined) grouped[cat] = []
    grouped[cat].push(m)
  }
  return grouped
})

const hasValidInput = computed(() => {
  if (!selectedDefinition.value) return false
  switch (selectedDefinition.value.value_type) {
    case 'numeric':
      return numericInput.value != null && !numericInvalid.value
    case 'text':
      return textInput.value.trim().length > 0
    case 'date':
      return dateInput.value.length > 0
    default:
      return false
  }
})

async function handleSave(): Promise<void> {
  if (!selectedDefinition.value || !hasValidInput.value || isSaving.value) return

  isSaving.value = true
  try {
    const { id } = selectedDefinition.value
    await upsertMetric(id, enteredValue.value, addedMeanwhile.value ?? null)
    resetInput()
  } catch (error) {
    reportSaveError('save the metric', error)
  } finally {
    isSaving.value = false
  }
}

function resetInput(): void {
  selectedDefinition.value = null
  numericInput.value = null
  textInput.value = ''
  dateInput.value = ''
}

async function handleDelete(metric: CaseMetricWithDefinition): Promise<void> {
  try {
    await deleteMetric(metric)
  } catch (error) {
    reportSaveError('delete the metric', error)
  }
}

function handleEnterOnSearch(): void {
  // If user typed something and no definitions match the search text, offer to create custom
  if (!searchQuery.value) return
  const query = searchQuery.value.toLowerCase()
  const hasMatch = availableDefinitions.value.some((d) => d.name.toLowerCase().includes(query))
  if (!hasMatch) {
    customName.value = searchedName.value = searchQuery.value
    showCreateDialog.value = true
  }
}

async function handleCreateDefinition(): Promise<void> {
  if (isCreating.value) return
  isCreating.value = true
  try {
    const def = await createDefinition(
      customName.value.trim(),
      customValueType.value,
      customUnit.value.trim(),
      customCategory.value.trim()
    )
    // Auto-select the new definition
    selectedDefinition.value = def
    showCreateDialog.value = false
    customName.value = ''
    customUnit.value = ''
    customCategory.value = 'Custom'
  } catch (error) {
    reportSaveError('create the metric', error)
  } finally {
    isCreating.value = false
  }
}

function formatMetricValue(metric: CaseMetricWithDefinition): string {
  if (metric.numeric_value !== null && metric.numeric_value !== undefined) {
    return String(metric.numeric_value)
  }
  if (metric.text_value !== null && metric.text_value !== undefined) {
    return metric.text_value
  }
  if (metric.date_value !== null && metric.date_value !== undefined) {
    return metric.date_value
  }
  return EMPTY_VALUE_PLACEHOLDER
}
</script>
