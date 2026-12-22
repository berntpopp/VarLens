<template>
  <FilterDrawerShell
    :open="open"
    :active-filter-count="activeFilterCount"
    :expanded-panels="expandedPanels"
    :all-panel-values="allPanelValues"
    @update:open="emit('update:open', $event)"
    @update:expanded-panels="expandedPanels = $event"
    @clear-all="clearAllFilters"
  >
    <v-expansion-panels v-model="expandedPanels" multiple variant="accordion">
      <VariantPropertySections />

      <FilterSectionHeader divider>Annotations</FilterSectionHeader>
      <AnnotationPanel :acmg-options="ACMG_FILTER_OPTIONS" />

      <FilterSectionHeader divider>Population &amp; Scores</FilterSectionHeader>
      <FilterDrawerPanel
        value="internal-frequency"
        :icon="mdiDatabase"
        :label="CARRIER_FREQUENCY_COPY.panel"
        :summary="summarizeInternalFilters(filters)"
      >
        <CarrierFrequencyField v-model="filters.maxInternalAf" />
        <MaxCarriersField v-model="filters.maxCarriers" scope="cohort" />
      </FilterDrawerPanel>
      <FilterDrawerPanel
        value="frequency"
        :icon="mdiEarth"
        label="gnomAD AF"
        :summary="summarizeGnomadAf(filters.maxGnomadAf)"
      >
        <GnomadAfField v-model="filters.maxGnomadAf" />
      </FilterDrawerPanel>
      <FilterDrawerPanel
        value="cadd"
        :icon="mdiAlertCircle"
        label="CADD"
        :summary="summarizeCadd(filters.minCadd)"
      >
        <CaddField v-model="filters.minCadd" />
      </FilterDrawerPanel>

      <StructuralVariantSection :scope="scope" />
    </v-expansion-panels>
  </FilterDrawerShell>
</template>

<script setup lang="ts">
import { computed, inject, provide, ref } from 'vue'
import { mdiAlertCircle, mdiDatabase, mdiEarth } from '@mdi/js'
import CaddField from '../filters/CaddField.vue'
import CarrierFrequencyField from '../filters/CarrierFrequencyField.vue'
import FilterDrawerShell from '../filters/FilterDrawerShell.vue'
import GnomadAfField from '../filters/GnomadAfField.vue'
import MaxCarriersField from '../filters/MaxCarriersField.vue'
import AnnotationPanel from '../filters/drawer/AnnotationPanel.vue'
import FilterDrawerPanel from '../filters/drawer/FilterDrawerPanel.vue'
import FilterSectionHeader from '../filters/drawer/FilterSectionHeader.vue'
import StructuralVariantSection from '../filters/drawer/StructuralVariantSection.vue'
import VariantPropertySections from '../filters/drawer/VariantPropertySections.vue'
import { FilterDrawerBaseKey } from '../filters/drawer/drawerState'
import { FilterResetCountKey, filterResetCount } from '../../utils/filters/filterReset'
import { CARRIER_FREQUENCY_COPY } from '../../config/uiCopyConfig'
import {
  ACMG_FILTER_OPTIONS,
  summarizeCadd,
  summarizeGnomadAf,
  summarizeInternalFilters
} from '../../utils/filters'
import type { CohortFilterDrawerState } from './cohortFilterDrawerTypes'

defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

const allPanelValues = [
  'search',
  'gene',
  'panels',
  'impact',
  'function',
  'clinvar',
  'annotations',
  'internal-frequency',
  'frequency',
  'cadd',
  'extension-columns'
]
const expandedPanels = ref<string[]>(['search', 'impact', 'frequency'])

const state = inject<CohortFilterDrawerState>('cohortFilterDrawerState')
if (!state) {
  throw new Error(
    'CohortFilterDrawer must be rendered inside CohortFilterBar (missing cohortFilterDrawerState)'
  )
}
// The sections shared with the other drawer read their state from here.
provide(FilterDrawerBaseKey, state)
provide(FilterResetCountKey, filterResetCount(state.filters))

const { filters, activeFilterCount, clearAllFilters, cohortCaseIds } = state

// The full cohort; null until its case ids are loaded
const scope = computed(() =>
  cohortCaseIds.value.length > 0 ? { caseIds: cohortCaseIds.value } : null
)
</script>
