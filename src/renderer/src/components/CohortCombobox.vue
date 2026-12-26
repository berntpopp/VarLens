<template>
  <v-combobox
    :model-value="modelValue"
    :items="availableCohorts"
    item-title="name"
    item-value="id"
    multiple
    chips
    closable-chips
    density="compact"
    variant="outlined"
    hide-details
    :disabled="disabled"
    placeholder="Assign cohorts..."
    return-object
    @update:model-value="handleSelectionChange"
  >
    <template #chip="{ item, props }">
      <v-chip v-bind="props" :color="getCohortColor(item.name)" size="small" label>
        {{ item.name }}
      </v-chip>
    </template>
    <template #item="{ item, props }">
      <v-list-item v-bind="props">
        <template #prepend>
          <v-icon :color="getCohortColor(item.name)" size="small" :icon="mdiTag" />
        </template>
      </v-list-item>
    </template>
    <template #no-data>
      <v-list-item>
        <v-list-item-title class="text-muted text-body-medium">
          Type to create a new cohort
        </v-list-item-title>
      </v-list-item>
    </template>
  </v-combobox>
</template>

<script setup lang="ts">
import { getCohortColor } from '../composables/useCaseMetadata'
import type { CohortGroup } from '../../../shared/types/api'
import { mdiTag } from '@mdi/js'

const props = defineProps<{
  modelValue: CohortGroup[]
  availableCohorts: CohortGroup[]
  disabled?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [cohorts: CohortGroup[]]
  'create:cohort': [name: string]
}>()

/**
 * Typed names arrive as strings next to the chosen cohorts. The parent stores
 * `update:modelValue` as the case's complete cohort list, so a new name must
 * not trigger one: it would replace the links without the cohort being created.
 */
function handleSelectionChange(newValue: (CohortGroup | string)[]): void {
  const selected = new Map<number, CohortGroup>()
  const newNames = new Set<string>()

  for (const item of newValue) {
    if (typeof item !== 'string') {
      selected.set(item.id, item)
      continue
    }
    const name = item.trim()
    const known = props.availableCohorts.find((cohort) => cohort.name === name)
    if (known) selected.set(known.id, known)
    else if (name !== '') newNames.add(name)
  }

  const unchanged =
    selected.size === props.modelValue.length && props.modelValue.every((c) => selected.has(c.id))
  if (!unchanged) emit('update:modelValue', [...selected.values()])
  for (const name of newNames) emit('create:cohort', name)
}
</script>
