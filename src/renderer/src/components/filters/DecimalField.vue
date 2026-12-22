<template>
  <v-text-field
    :model-value="text"
    inputmode="decimal"
    autocomplete="off"
    density="compact"
    variant="outlined"
    :readonly="readonly"
    :hint="shownHint"
    persistent-hint
    hide-details="auto"
    :error-messages="error === '' ? errorMessages : error"
    :aria-invalid="error !== '' || undefined"
    :suffix="percent ? '%' : undefined"
    @update:model-value="onInput"
    @blur="onBlur"
    @keydown.enter="commit"
    @keydown.up.prevent="onStep(1)"
    @keydown.down.prevent="onStep(-1)"
  />
</template>

<script setup lang="ts">
/**
 * The number field of the filters: a text field with one parser for every
 * browser language (see parseDecimal). The model is the number, or null while
 * the field is empty or holds text that is not a usable number; such text stays
 * on screen with its error, also after the field is left.
 *
 * With `percent` the user reads and types a percentage while the model stays
 * the fraction that is stored, saved and queried (0.01 is shown as 1 %).
 * `min`, `max` and `step` are in the unit that is typed.
 */
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { FilterResetCountKey } from '../../utils/filters/filterReset'
import { DECIMAL_INPUT_ERROR, parseDecimal } from '../../utils/parse-decimal'

const props = defineProps<{
  min?: number
  /** Highest value; a larger number counts as this one. */
  max?: number
  /** Change per Arrow Up / Arrow Down key. */
  step?: number
  /** Drops the decimals of a typed number. */
  integer?: boolean
  percent?: boolean
  readonly?: boolean
  hint?: string
  /** Set when 0 is not a possible limit: the message shown for it. */
  zeroError?: string
  /**
   * For a stored value: reports the number once, on Enter or when the field is
   * left, and nothing while the text is unusable.
   */
  lazy?: boolean
  /** Problems found elsewhere, shown when the text itself is fine. */
  errorMessages?: string[]
}>()

const model = defineModel<number | null>()
/** True while the field holds text that is not a usable number. */
const invalid = defineModel<boolean>('invalid', { default: false })

/** toPrecision drops float noise: 0.07 * 100 = 7.000000000000001. */
const clean = (value: number): number => Number(value.toPrecision(12))

function toText(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  if (value === 0 && props.zeroError !== undefined) return ''
  return String(props.percent ? clean(value * 100) : value)
}

function problemOf(raw: string): string {
  if (raw.trim() === '') return ''
  const typed = parseDecimal(raw)
  if (typed === null) return DECIMAL_INPUT_ERROR
  if (typed === 0 && props.zeroError !== undefined) return props.zeroError
  if (props.min !== undefined && typed < props.min) return `Enter a number of ${props.min} or more.`
  return ''
}

/** The model value a text stands for; null when it is empty or not usable. */
function parse(raw: string): number | null {
  const typed = parseDecimal(raw)
  if (typed === null || problemOf(raw) !== '') return null
  const limited = Math.min(props.integer ? Math.trunc(typed) : typed, props.max ?? Infinity)
  return props.percent ? clean(limited / 100) : limited
}

const resetCount = inject(FilterResetCountKey, null)
const text = ref(toText(model.value))
const error = computed(() => problemOf(text.value))

const shownHint = computed(() => {
  const isOver = props.max !== undefined && (parseDecimal(text.value) ?? 0) > props.max
  return isOver ? `The highest value is ${props.max}.` : props.hint
})

function setText(next: string): void {
  text.value = next
  invalid.value = error.value !== ''
}

/** True while a `lazy` field holds input it has not reported. */
let isPending = false

function commit(): void {
  if (!isPending || error.value !== '') return
  isPending = false
  model.value = parse(text.value)
}

function onInput(raw: string | null): void {
  setText(raw ?? '')
  if (props.lazy) isPending = true
  else model.value = parse(text.value)
}

function onBlur(): void {
  if (error.value !== '') return
  // The owner of a lazy field may still be saving: show what was entered.
  const value = isPending ? parse(text.value) : model.value
  commit()
  setText(toText(value))
}

onBeforeUnmount(commit)

/** Drops the text and its error, also when there is no value to clear. */
function clear(): void {
  isPending = false
  setText('')
  if (model.value !== null && model.value !== undefined) model.value = null
}
defineExpose({ clear })

watch(
  () => resetCount?.value,
  () => setText(toText(model.value))
)

function onStep(direction: 1 | -1): void {
  if (props.step === undefined || props.readonly) return
  const next = clean((parseDecimal(text.value) ?? 0) + direction * props.step)
  onInput(String(Math.min(Math.max(next, props.min ?? -Infinity), props.max ?? Infinity)))
}

// Changed elsewhere (chip, saved preset, link, "Clear all"). What the user is
// typing stays as typed ("0,50") while it means the same value.
watch(model, (value) => {
  if (parse(text.value) === (value ?? null)) return
  isPending = false
  setText(toText(value))
})
</script>
