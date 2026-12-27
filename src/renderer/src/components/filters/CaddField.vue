<template>
  <ThresholdField
    v-model="model"
    label="Min CADD score"
    :presets="CADD_PRESETS"
    :max="DOMAIN_CONFIG.MAX_CADD_SCORE"
    :step="1"
  />
</template>

<script setup lang="ts">
/** Min CADD score (`minCadd`). One control for the case and the cohort drawer. */
import ThresholdField from './ThresholdField.vue'
import { CADD_PRESETS } from '../../utils/filters/constants'
import { DOMAIN_CONFIG } from '../../../../shared/config/domain.config'

const model = defineModel<number | null>({ required: true })
</script>
