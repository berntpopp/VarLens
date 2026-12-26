<template>
  <ThresholdField
    v-model="model"
    :label="CARRIER_FREQUENCY_COPY.field"
    :presets="CARRIER_FREQUENCY_PRESETS"
    percent
    :max="100"
    :step="0.1"
    :hint="CARRIER_FREQUENCY_COPY.hint"
    :zero-error="CARRIER_FREQUENCY_COPY.zero"
  />
</template>

<script setup lang="ts">
/**
 * Max cohort carrier frequency (`maxInternalAf`, a fraction). One control for
 * the case and the cohort drawer (#555).
 */
import ThresholdField from './ThresholdField.vue'
import { CARRIER_FREQUENCY_COPY, CARRIER_FREQUENCY_PRESETS } from '../../config/uiCopyConfig'

const model = defineModel<number | null>({ required: true })
</script>
