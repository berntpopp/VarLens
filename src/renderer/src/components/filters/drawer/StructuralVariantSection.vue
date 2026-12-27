<template>
  <FilterSectionHeader divider>Structural Variants</FilterSectionHeader>

  <!-- Extension column filters (SV / CNV / STR) -->
  <FilterDrawerPanel
    value="extension-columns"
    :icon="mdiDna"
    label="Structural Variants"
    :active="count > 0"
    :summary="`${count} filter${count === 1 ? '' : 's'}`"
  >
    <FilterTypeNarrowingChip
      :column-filters="filters.columnFilters"
      @clear-filter="onClearTypeFilter"
    />
    <ExtensionColumnFilters
      v-if="scope !== null"
      :scope="scope"
      :model-value="filters.columnFilters"
      @update:model-value="onColumnFiltersUpdate"
    />
    <div v-else class="text-caption text-medium-emphasis py-2">Loading cohort cases...</div>
  </FilterDrawerPanel>
</template>

<script setup lang="ts">
/** SV, CNV and STR column filters of the case and the cohort drawer. */
import { computed } from 'vue'
import { mdiDna } from '@mdi/js'
import ExtensionColumnFilters from '../ExtensionColumnFilters.vue'
import FilterTypeNarrowingChip from '../FilterTypeNarrowingChip.vue'
import FilterDrawerPanel from './FilterDrawerPanel.vue'
import FilterSectionHeader from './FilterSectionHeader.vue'
import { useFilterDrawerBase } from './drawerState'

defineProps<{
  /** The cases whose columns are offered; null while they are not known yet */
  scope: { caseId: number } | { caseIds: number[] } | null
}>()

const { filters, onColumnFiltersUpdate, onClearTypeFilter } = useFilterDrawerBase()
const count = computed(() => Object.keys(filters.value.columnFilters).length)
</script>
