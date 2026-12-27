<template>
  <v-card min-width="200" max-width="300" class="filter-popup">
    <v-card-title class="text-caption font-weight-medium py-1 px-3">
      Filter: {{ columnTitle }}
    </v-card-title>
    <v-divider />
    <v-card-text class="pa-2">
      <v-combobox
        v-model="filterValue"
        v-model:search="typedText"
        :items="suggestions"
        :placeholder="`Filter ${columnTitle}...`"
        :aria-label="`Filter ${columnTitle}`"
        density="compact"
        variant="outlined"
        clearable
        hint="Matches any part of the value, upper or lower case."
        persistent-hint
        :prepend-inner-icon="mdiMagnify"
        @keydown.enter="onApply"
      />
    </v-card-text>
    <v-divider />
    <v-card-actions class="pa-1 px-2">
      <v-btn size="x-small" variant="text" @click="onClear">Clear</v-btn>
      <v-spacer />
      <v-btn size="x-small" variant="text" color="primary" @click="onApply">Apply</v-btn>
    </v-card-actions>
  </v-card>
</template>

<script setup lang="ts">
/**
 * TextSuggestColumnFilter - Per-column text filter.
 *
 * Free text, with the distinct column values as suggestions when the backend
 * lists them (it does not for a column with many values, such as cDNA).
 * Emits a 'like' operator filter: a case-insensitive "contains" on SQLite and
 * PostgreSQL, so a typed part of a value finds it.
 */
import { ref } from 'vue'
import type { ColumnFilterOperator } from '../../../../shared/types/column-filters'
import { mdiMagnify } from '@mdi/js'

interface Props {
  /** Column display name shown in the card title */
  columnTitle: string
  /** Suggestion list from column metadata distinct values */
  suggestions: string[]
  /** Pre-filled text value */
  initialValue?: string
}

const props = withDefaults(defineProps<Props>(), {
  initialValue: ''
})

const emit = defineEmits<{
  apply: [payload: { operator: ColumnFilterOperator; value: string }]
  clear: []
}>()

const filterValue = ref<string | null>(props.initialValue)
/** The text in the field, also before Enter or a suggestion commits it to the value. */
const typedText = ref<string>(props.initialValue)

function onApply() {
  const value = typedText.value.trim()
  // Applying an emptied field removes the filter.
  if (value === '') emit('clear')
  else emit('apply', { operator: 'like', value })
}

function onClear() {
  emit('clear')
}
</script>
