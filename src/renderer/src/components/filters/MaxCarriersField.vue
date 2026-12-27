<template>
  <DecimalField
    v-model="model"
    class="mt-3"
    integer
    :step="1"
    :min="1"
    :max="MAX_CARRIERS"
    :label="CARRIER_FREQUENCY_COPY.maxCarriersLabel"
    :hint="hint"
    clearable
    data-testid="max-carriers-field"
  />
</template>

<script setup lang="ts">
import { computed } from 'vue'
import DecimalField from './DecimalField.vue'
import { MAX_CARRIERS } from '../../utils/filters/maxCarriers'
import { CARRIER_FREQUENCY_COPY } from '../../config/uiCopyConfig'

const props = defineProps<{
  /** The case view says that the open case counts too */
  scope: 'case' | 'cohort'
}>()

/** The cap, or null when the filter is off */
const model = defineModel<number | null>({ required: true })

const hint = computed(() => CARRIER_FREQUENCY_COPY.maxCarriersHint[props.scope])
</script>
