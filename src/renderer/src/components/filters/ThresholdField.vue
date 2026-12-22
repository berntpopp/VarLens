<template>
  <div class="d-flex ga-1 flex-wrap mb-2">
    <v-chip
      v-for="preset in presets"
      :key="preset.value"
      :color="model === preset.value ? 'primary' : undefined"
      :variant="model === preset.value ? 'flat' : 'outlined'"
      role="button"
      :aria-pressed="model === preset.value"
      size="small"
      label
      @click="model = model === preset.value ? null : preset.value"
    >
      {{ preset.label }}
    </v-chip>
  </div>
  <DecimalField
    v-model="model"
    :min="0"
    :max="max"
    :step="step"
    :percent="percent"
    :label="label"
    :hint="hint"
    :zero-error="zeroError"
    clearable
  />
</template>

<script setup lang="ts">
/**
 * One threshold of the filter drawers: preset chips and a number field for the
 * same value. The value is the only state, so a chip, a typed number, a saved
 * preset, a restored link and "Clear all" always show the same threshold.
 */
import DecimalField from './DecimalField.vue'

defineProps<{
  label: string
  presets: readonly { label: string; value: number }[]
  percent?: boolean
  max?: number
  step?: number
  hint?: string
  zeroError?: string
}>()

const model = defineModel<number | null>({ required: true })
</script>
