<template>
  <ThresholdField
    v-model="model"
    label="Max gnomAD AF"
    :presets="AF_PRESETS"
    percent
    :max="100"
    :step="0.01"
    :hint="hint"
  />
</template>

<script setup lang="ts">
/**
 * Max gnomAD allele frequency (`maxGnomadAf`, a fraction), typed in percent
 * like the presets and the chips. One control for the case and cohort drawer.
 * The table column and the column filter show the fraction, so the hint says it.
 */
import { computed } from 'vue'
import ThresholdField from './ThresholdField.vue'
import { AF_PRESETS } from '../../utils/filters/constants'

const model = defineModel<number | null>({ required: true })

const hint = computed(() => {
  if (model.value === null) return '1 % is 0.01 in the gnomAD AF column. Missing values are kept.'
  if (model.value === 0) return 'Only variants without an allele in gnomAD, or not in gnomAD.'
  return `= ${model.value} in the gnomAD AF column. Missing values are kept.`
})
</script>
