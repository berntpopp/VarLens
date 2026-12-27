<template>
  <v-expansion-panel :value="value">
    <FilterPanelTitle
      :icon="icon"
      :label="label"
      :active="active ?? isFilterGroupActive(value)"
      :value-summary="summary"
    />
    <v-expansion-panel-text>
      <slot />
    </v-expansion-panel-text>
  </v-expansion-panel>
</template>

<script setup lang="ts">
/** One collapsible filter group of the case or the cohort drawer. */
import FilterPanelTitle from '../FilterPanelTitle.vue'
import { useFilterDrawerBase } from './drawerState'

// undefined, not false: a missing `active` asks the drawer state.
withDefaults(
  defineProps<{
    /** Panel id, also the filter group id asked for "Active" */
    value: string
    icon: string
    label: string
    /** Shown next to the title while the filter is active */
    summary?: string
    active?: boolean
  }>(),
  { active: undefined, summary: undefined }
)

const { isFilterGroupActive } = useFilterDrawerBase()
</script>
