<template>
  <v-text-field
    :model-value="text"
    inputmode="decimal"
    autocomplete="off"
    density="compact"
    variant="outlined"
    :readonly="readonly"
    :disabled="disabled"
    :data-problem-key="dataProblemKey"
    :hint="shownHint"
    persistent-hint
    hide-details="auto"
    :error-messages="error === '' ? errorMessages : shownError"
    :aria-invalid="error !== '' || undefined"
    :suffix="percent ? '%' : undefined"
    @update:model-value="onInput"
    @focus="onFocus"
    @blur="onBlur"
    @keydown.enter="commit"
    @keydown.up.prevent="onStep(1)"
    @keydown.down.prevent="onStep(-1)"
  />
</template>

<script setup lang="ts">
/**
 * The number field of the app: a text field with one parser for every browser
 * language (see parseDecimal). The model is the number, or null for an empty
 * field. Text that is not a usable number stays on screen with its error, and
 * the model goes back to the value from before the edit: never the part that
 * was typed so far ("2" of "2,000") and never null, which often means "no
 * limit". A form with a commit button (useNumberForm) must not commit then; a
 * live filter goes on with that value, and the error says which one it is.
 *
 * With `percent` the user reads and types a percentage while the model stays
 * the fraction that is stored, saved and queried (0.01 is shown as 1 %).
 * `min`, `max` and `step` are in the unit that is typed.
 */
import { computed, inject, onBeforeUnmount, ref, useAttrs, watch } from 'vue'
import { NumberFormKey } from '../../composables/useNumberForm'
import { FilterResetCountKey } from '../../utils/filters/filterReset'
import { DECIMAL_INPUT_ERROR, parseDecimal, WHOLE_INPUT_ERROR } from '../../utils/parse-decimal'

const props = defineProps<{
  min?: number
  /** Highest value; a larger number counts as this one. */
  max?: number
  /** Change per Arrow Up / Arrow Down key. */
  step?: number
  /** Takes whole numbers only. */
  integer?: boolean
  percent?: boolean
  readonly?: boolean
  disabled?: boolean
  /** An empty field is a problem, not "no limit". */
  required?: boolean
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
  /** Where the value belongs in its form, for a list of problems. */
  dataProblemKey?: string
}>()

const model = defineModel<number | null>()
/** True while the field holds text that is not a usable number. */
const invalid = defineModel<boolean>('invalid', { default: false })

const attrs = useAttrs()
const form = inject(NumberFormKey, null)
const resetCount = inject(FilterResetCountKey, null)

/** toPrecision drops float noise: 0.07 * 100 = 7.000000000000001. */
const clean = (value: number): number => Number(value.toPrecision(12))

function toText(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  if (value === 0 && props.zeroError !== undefined) return ''
  return String(props.percent ? clean(value * 100) : value)
}

function problemOf(raw: string): string {
  if (props.disabled) return ''
  if (raw.trim() === '') return props.required ? 'Enter a number.' : ''
  const typed = parseDecimal(raw, props.integer)
  if (typed === null) return props.integer ? WHOLE_INPUT_ERROR : DECIMAL_INPUT_ERROR
  if (typed === 0 && props.zeroError !== undefined) return props.zeroError
  if (props.min !== undefined && typed < props.min) return `Enter a number of ${props.min} or more.`
  return ''
}

/** The model value a text stands for; null when it is empty or not usable. */
function parse(raw: string): number | null {
  const typed = parseDecimal(raw, props.integer)
  if (typed === null || problemOf(raw) !== '') return null
  const limited = Math.min(typed, props.max ?? Infinity)
  return props.percent ? clean(limited / 100) : limited
}

const text = ref(toText(model.value))
const error = computed(() => problemOf(text.value))

/** The value from before the edit: the model goes back to it for unusable text. */
const before = ref(model.value ?? null)
/** What this field last put in the model; any other new value comes from outside. */
let lastSent: number | null | undefined

function send(value: number | null): void {
  lastSent = value
  model.value = value
}

const shownError = computed(() => {
  if (resetCount === null || form !== null) return error.value
  const kept = toText(before.value)
  const state = kept === '' ? 'stays off' : `stays at ${kept}${props.percent ? ' %' : ''}`
  return `${error.value} The filter ${state}.`
})

const shownHint = computed(() => {
  const isOver = props.max !== undefined && (parseDecimal(text.value) ?? 0) > props.max
  return isOver ? `The highest value is ${props.max}.` : props.hint
})

function setText(next: string): void {
  text.value = next
  invalid.value = error.value !== ''
}

const id = Symbol('number field')
watch(
  [error, () => props.dataProblemKey],
  ([message, key]) =>
    form?.report(
      id,
      message === ''
        ? null
        : { label: String(attrs.label ?? attrs['aria-label'] ?? 'Number'), message, key }
    ),
  { immediate: true }
)

/** True while a `lazy` field holds input it has not reported. */
let isPending = false

function commit(): void {
  if (!isPending || error.value !== '') return
  isPending = false
  send(parse(text.value))
}

function onInput(raw: string | null): void {
  setText(raw ?? '')
  if (props.lazy) isPending = true
  else send(error.value === '' ? parse(text.value) : before.value)
}

function onFocus(): void {
  if (error.value === '') before.value = model.value ?? null
}

function onBlur(): void {
  if (error.value !== '') return
  // The owner of a lazy field may still be saving: show what was entered.
  const value = isPending ? parse(text.value) : (model.value ?? null)
  commit()
  before.value = value
  setText(toText(value))
}

onBeforeUnmount(() => {
  commit()
  form?.report(id, null)
  invalid.value = false
})

/** Shows a value that was not typed here, and drops the text and its error. */
function show(value: number | null): void {
  isPending = false
  lastSent = undefined
  before.value = value
  setText(toText(value))
}

/** Empties the field, also when there is no value to clear. */
function clear(): void {
  show(null)
  if (model.value !== null && model.value !== undefined) model.value = null
}
defineExpose({ clear })

watch([() => resetCount?.value, () => props.disabled], () => show(model.value ?? null))

function onStep(direction: 1 | -1): void {
  if (props.step === undefined || props.readonly) return
  const from = parseDecimal(error.value === '' ? text.value : toText(model.value)) ?? 0
  const next = clean(from + direction * props.step)
  onInput(String(Math.min(Math.max(next, props.min ?? -Infinity), props.max ?? Infinity)))
}

// Changed elsewhere (chip, saved preset, link, "Clear all"). What the user is
// typing stays as typed ("0,50") while it means the same value.
watch(model, (value) => {
  const next = value ?? null
  if (next === lastSent) return
  if (error.value !== '' || parse(text.value) !== next) show(next)
  else before.value = next
})
</script>
