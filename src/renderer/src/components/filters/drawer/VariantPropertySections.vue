<template>
  <FilterSectionHeader>Variant Properties</FilterSectionHeader>

  <!-- Search (ALWAYS first) -->
  <FilterDrawerPanel value="search" :icon="mdiMagnify" label="Search" :summary="searchText">
    <DslSearchBar
      :raw-input="dslInput"
      :suggestions="dslSuggestions"
      :is-dsl-mode="isDslMode"
      :errors="dslErrors"
      :not-applied="isDraftPending"
      @update:raw-input="dslInput = $event"
      @apply="onDslApply()"
      @clear="onDslClear()"
      @select-suggestion="onDslSuggestionSelect($event)"
    />
  </FilterDrawerPanel>

  <DrawerPresets />

  <FilterDrawerPanel value="gene" :icon="mdiDna" label="Gene" :summary="filters.geneSymbol">
    <v-autocomplete
      :model-value="filters.geneSymbol"
      :items="geneSymbolSuggestions"
      :loading="loadingSuggestions"
      density="compact"
      variant="outlined"
      hide-details
      clearable
      placeholder="Search gene symbol (e.g. BRCA1)"
      aria-label="Filter by gene symbol"
      :prepend-inner-icon="mdiMagnify"
      @update:model-value="filters.geneSymbol = $event ?? ''"
      @update:search="debouncedGeneSearch"
    />
  </FilterDrawerPanel>

  <FilterDrawerPanel
    value="panels"
    :icon="mdiPlaylistEdit"
    label="Gene Panels"
    :summary="`${filters.activePanelIds.length} panel(s)`"
  >
    <PanelFilterSection
      :active-panel-ids="filters.activePanelIds"
      :panel-padding-bp="filters.panelPaddingBp"
      :refresh-key="panelRevision"
      @update:active-panel-ids="filters.activePanelIds = $event"
      @update:panel-padding-bp="filters.panelPaddingBp = $event"
      @open-manager="panelManagerOpen = true"
    />
  </FilterDrawerPanel>

  <FilterDrawerPanel value="impact" :icon="mdiFlash" label="Impact" :summary="impactSummary">
    <div class="d-flex ga-1 flex-wrap mb-2">
      <v-chip
        v-for="preset in IMPACT_PRESETS"
        :key="preset.value"
        :color="selectedImpactPresets.includes(preset.value) ? preset.color : undefined"
        :variant="selectedImpactPresets.includes(preset.value) ? 'flat' : 'outlined'"
        size="small"
        label
        @click="toggleImpactPreset(preset.value)"
      >
        {{ preset.label }}
      </v-chip>
    </div>
    <v-select
      v-model="filters.consequences"
      :items="offeredImpactLevels(columnMeta)"
      multiple
      chips
      closable-chips
      density="compact"
      variant="outlined"
      hide-details
      clearable
      placeholder="Specific consequences..."
    />
  </FilterDrawerPanel>

  <FilterDrawerPanel
    value="function"
    :icon="mdiFunction"
    label="Consequence"
    :summary="`${filters.funcs.length} selected`"
  >
    <GroupedMultiSelect
      v-model="filters.funcs"
      :config="consequenceGroups"
      :available-values="offeredConsequenceTerms(columnMeta)"
      label="Consequence"
      placeholder="Select..."
      :icon="mdiFunction"
    />
  </FilterDrawerPanel>

  <FilterDrawerPanel
    value="clinvar"
    :icon="mdiHospitalBox"
    label="ClinVar"
    :summary="`${filters.clinvars.length} selected`"
  >
    <GroupedMultiSelect
      v-model="filters.clinvars"
      :config="clinvarGroups"
      :available-values="offeredClinvarValues(columnMeta)"
      label="ClinVar"
      placeholder="Select..."
      :icon="mdiHospitalBox"
    />
  </FilterDrawerPanel>

  <PanelManagerDialog v-model="panelManagerOpen" @panels-changed="bumpPanelRevision" />
</template>

<script setup lang="ts">
/**
 * Search, presets, gene, panels, impact, consequence and ClinVar: the first
 * section of the case and the cohort drawer.
 */
import { computed, ref } from 'vue'
import { mdiDna, mdiFlash, mdiFunction, mdiHospitalBox, mdiMagnify, mdiPlaylistEdit } from '@mdi/js'
import DslSearchBar from '../../DslSearchBar.vue'
import GroupedMultiSelect from '../../GroupedMultiSelect.vue'
import PanelFilterSection from '../../panels/PanelFilterSection.vue'
import PanelManagerDialog from '../../panels/PanelManagerDialog.vue'
import DrawerPresets from './DrawerPresets.vue'
import FilterDrawerPanel from './FilterDrawerPanel.vue'
import FilterSectionHeader from './FilterSectionHeader.vue'
import { clinvarGroups, consequenceGroups } from '../../../config/filterGroups'
import { useDebounce } from '../../../composables/useDebounce'
import { bumpPanelRevision, panelRevision } from '../../../composables/usePanelRevision'
import { IMPACT_PRESETS } from '../../../utils/filters'
import {
  offeredClinvarValues,
  offeredConsequenceTerms,
  offeredImpactLevels
} from '../../../utils/filters/offeredValues'
import { useFilterDrawerBase } from './drawerState'

const {
  filters,
  searchText,
  selectedImpactPresets,
  columnMeta,
  geneSymbolSuggestions,
  loadingSuggestions,
  searchGeneSymbols,
  dslInput,
  dslSuggestions,
  isDslMode,
  dslErrors,
  isDraftPending,
  onDslApply,
  onDslClear,
  onDslSuggestionSelect
} = useFilterDrawerBase()

const panelManagerOpen = ref(false)

const { debouncedFn: debouncedGeneSearch } = useDebounce((q: string) => {
  void searchGeneSymbols(q)
}, 200)

const impactSummary = computed(() =>
  selectedImpactPresets.value.length > 0
    ? selectedImpactPresets.value.join(', ')
    : `${filters.value.consequences.length} selected`
)

function toggleImpactPreset(value: string): void {
  const current = selectedImpactPresets.value
  selectedImpactPresets.value = current.includes(value)
    ? current.filter((v) => v !== value)
    : [...current, value]
}
</script>
