<script setup lang="ts">
/** Batch review: the samples of one JSON file, each with its case name. */
import { computed } from 'vue'
import type { BatchSampleRow } from '../../composables/useBatchSampleChoices'
import { BATCH_SAMPLE_COPY } from '../../config/importConfig'

const props = defineProps<{ fileName: string; rows: BatchSampleRow[] }>()
defineEmits<{
  select: [key: string, selected: boolean]
  rename: [key: string, caseName: string]
}>()

const selectedCount = computed(() => props.rows.filter((row) => row.selected).length)
const labelOf = (sample: string): string =>
  sample.trim() === '' ? BATCH_SAMPLE_COPY.unnamed : sample
</script>

<template>
  <div class="mb-3" data-testid="batch-sample-list">
    <div class="text-body-medium">{{ fileName }}</div>
    <div class="text-body-small text-medium-emphasis mb-1">
      {{ BATCH_SAMPLE_COPY.selected(selectedCount, rows.length) }}
    </div>
    <div v-for="row in rows" :key="row.key" class="d-flex align-center ga-2 mb-2">
      <v-checkbox
        :model-value="row.selected"
        :label="labelOf(row.sample)"
        :disabled="row.repeated"
        density="compact"
        hide-details
        class="flex-grow-0"
        @update:model-value="$emit('select', row.key, $event === true)"
      />
      <span v-if="row.repeated" class="text-body-small text-error">
        {{ BATCH_SAMPLE_COPY.repeated }}
      </span>
      <v-text-field
        v-else-if="row.selected"
        :model-value="row.caseName"
        :aria-label="BATCH_SAMPLE_COPY.caseNameOf(labelOf(row.sample))"
        :error-messages="row.error ?? undefined"
        :messages="row.isDuplicate ? BATCH_SAMPLE_COPY.exists : undefined"
        label="Case name"
        name="caseName"
        variant="outlined"
        density="compact"
        hide-details="auto"
        class="flex-grow-1"
        @update:model-value="$emit('rename', row.key, $event ?? '')"
      />
    </div>
  </div>
</template>
