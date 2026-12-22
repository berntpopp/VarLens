<template>
  <div class="d-flex ga-1 flex-wrap mb-2">
    <v-chip
      v-for="preset in presets"
      :key="preset.value"
      :color="model === preset.value ? 'primary' : undefined"
      :variant="model === preset.value ? 'flat' : 'outlined'"
      :aria-pressed="model === preset.value"
      size="small"
      label
      @click="model = model === preset.value ? null : preset.value"
    >
      {{ preset.label }}
    </v-chip>
  </div>
  <v-text-field
    :model-value="text"
    density="compact"
    variant="outlined"
    type="number"
    min="0"
    :max="max"
    :step="step"
    :label="label"
    :hint="hint"
    persistent-hint
    :hide-details="hint === undefined && error === '' ? true : 'auto'"
    :error-messages="error"
    :suffix="percent ? '%' : undefined"
    clearable
    @update:model-value="onInput"
    @blur="text = toText(model)"
  />
</template>

<script setup lang="ts">
/**
 * One threshold of the filter drawers: preset chips and a number field for the
 * same value. The value is the only state, so a chip, a typed number, a saved
 * preset, a restored link and "Clear all" always show the same threshold.
 *
 * With `percent` the user reads and types a percentage while the value stays
 * the fraction that is stored, saved and queried (0.01 is shown as 1 %).
 */
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  label: string
  presets: readonly { label: string; value: number }[]
  percent?: boolean
  max?: number
  step?: string
  hint?: string
  /** Set when 0 is not a possible limit: the message shown for it. */
  zeroError?: string
}>()

const model = defineModel<number | null>({ required: true })

/** toPrecision drops float noise: 0.07 * 100 = 7.000000000000001. */
const clean = (value: number): number => Number(value.toPrecision(12))

function toText(value: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  if (value === 0 && props.zeroError !== undefined) return ''
  return String(props.percent ? clean(value * 100) : value)
}

/** The threshold a text stands for; null when it is empty or not usable. */
function parse(raw: string): number | null {
  const typed = raw === '' ? NaN : Number(raw)
  if (!Number.isFinite(typed) || typed < 0) return null
  if (typed === 0 && props.zeroError !== undefined) return null
  const limited = Math.min(typed, props.max ?? Infinity)
  return props.percent ? clean(limited / 100) : limited
}

const text = ref(toText(model.value))

function onInput(raw: string | number | null): void {
  text.value = String(raw ?? '')
  model.value = parse(text.value)
}

// Changed elsewhere (chip, saved preset, link, "Clear all"). What the user is
// typing stays as typed ("0.50") while it means the same value.
watch(model, (value) => {
  if (parse(text.value) !== value) text.value = toText(value)
})

const error = computed(() => {
  if (text.value === '' || parse(text.value) !== null) return ''
  return Number(text.value) === 0 ? (props.zeroError ?? '') : 'Enter a number of 0 or more.'
})
</script>
