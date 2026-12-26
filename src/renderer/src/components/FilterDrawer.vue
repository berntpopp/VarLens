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

      <FilterSectionHeader divider>Population &amp; Scores</FilterSectionHeader>
      <FilterDrawerPanel
        value="frequency"
        :icon="mdiEarth"
        label="Frequency"
        :summary="summarizeGnomadAf(filters.maxGnomadAf)"
      >
        <GnomadAfField v-model="filters.maxGnomadAf" />
      </FilterDrawerPanel>
      <FilterDrawerPanel
        value="internal-frequency"
        :icon="mdiDatabase"
        :label="CARRIER_FREQUENCY_COPY.panel"
        :summary="summarizeInternalFilters(filters)"
      >
        <CarrierFrequencyField v-model="filters.maxInternalAf" />
        <MaxCarriersField v-model="filters.maxCarriers" scope="case" />
      </FilterDrawerPanel>
      <FilterDrawerPanel
        value="cadd"
        :icon="mdiAlertCircle"
        label="CADD"
        :summary="summarizeCadd(filters.minCadd)"
      >
        <CaddField v-model="filters.minCadd" />
      </FilterDrawerPanel>

      <FilterSectionHeader divider>Annotations</FilterSectionHeader>
      <TagsPanel :available-tags="availableTags" @remove="removeTagFilter" />
      <AnnotationPanel :acmg-options="ACMG_FILTER_OPTIONS_LONG">
        <div class="text-body-small text-medium-emphasis mb-1 mt-1">Annotation Scope</div>
        <AnnotationScopeToggle v-model="filters.annotationScope" class="mb-3" />
      </AnnotationPanel>

      <FilterSectionHeader divider>Inheritance</FilterSectionHeader>
      <InheritancePanel />

      <StructuralVariantSection :scope="scope" />
    </v-expansion-panels>
  </FilterDrawerShell>
</template>

<script setup lang="ts">
import { computed, inject, provide, ref } from 'vue'
import { mdiAlertCircle, mdiDatabase, mdiEarth } from '@mdi/js'
import AnnotationScopeToggle from './AnnotationScopeToggle.vue'
import CaddField from './filters/CaddField.vue'
import CarrierFrequencyField from './filters/CarrierFrequencyField.vue'
import FilterDrawerShell from './filters/FilterDrawerShell.vue'
import GnomadAfField from './filters/GnomadAfField.vue'
import MaxCarriersField from './filters/MaxCarriersField.vue'
import AnnotationPanel from './filters/drawer/AnnotationPanel.vue'
import FilterDrawerPanel from './filters/drawer/FilterDrawerPanel.vue'
import FilterSectionHeader from './filters/drawer/FilterSectionHeader.vue'
import InheritancePanel from './filters/drawer/InheritancePanel.vue'
import StructuralVariantSection from './filters/drawer/StructuralVariantSection.vue'
import TagsPanel from './filters/drawer/TagsPanel.vue'
import VariantPropertySections from './filters/drawer/VariantPropertySections.vue'
import { FilterDrawerBaseKey } from './filters/drawer/drawerState'
import { FilterResetCountKey, filterResetCount } from '../utils/filters/filterReset'
import { CARRIER_FREQUENCY_COPY } from '../config/uiCopyConfig'
import {
  ACMG_FILTER_OPTIONS_LONG,
  summarizeCadd,
  summarizeGnomadAf,
  summarizeInternalFilters
} from '../utils/filters'
import type { FilterDrawerState } from './filterDrawerTypes'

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
  'frequency',
  'internal-frequency',
  'cadd',
  'tags',
  'annotations',
  'inheritance',
  'extension-columns'
]
const expandedPanels = ref<string[]>(['search', 'impact', 'frequency'])

const state = inject<FilterDrawerState>('filterDrawerState')
if (!state) {
  throw new Error('FilterDrawer must be rendered inside FilterToolbar (missing filterDrawerState)')
}
// The sections shared with the other drawer read their state from here.
provide(FilterDrawerBaseKey, state)
provide(FilterResetCountKey, filterResetCount(state.filters))

const { filters, availableTags, activeFilterCount, removeTagFilter, clearAllFilters, caseId } =
  state

const scope = computed(() => ({ caseId: caseId.value }))
</script>
