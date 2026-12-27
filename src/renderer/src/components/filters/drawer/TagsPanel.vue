<template>
  <FilterDrawerPanel
    value="tags"
    :icon="mdiTagMultiple"
    label="Tags"
    :summary="`${filters.tagIds.length} tags`"
  >
    <v-select
      v-model="filters.tagIds"
      :items="availableTags"
      item-title="name"
      item-value="id"
      density="compact"
      variant="outlined"
      hide-details
      multiple
      chips
      closable-chips
      placeholder="Filter by tags..."
      aria-label="Filter by tags"
    >
      <template #chip="{ item }">
        <v-chip
          closable
          size="small"
          :color="(item as unknown as Tag).color"
          variant="flat"
          @click:close="emit('remove', (item as unknown as Tag).id)"
        >
          {{ (item as unknown as Tag).name }}
        </v-chip>
      </template>
      <template #item="{ item, props: itemProps }">
        <v-list-item v-bind="itemProps" :title="undefined">
          <template #prepend>
            <v-icon :color="(item as unknown as Tag).color" size="small" :icon="mdiCircle" />
          </template>
          <v-list-item-title>{{ (item as unknown as Tag).name }}</v-list-item-title>
        </v-list-item>
      </template>
    </v-select>
  </FilterDrawerPanel>
</template>

<script setup lang="ts">
/** Tag filter of the case and the cohort drawer: any of the selected tags. */
import { mdiCircle, mdiTagMultiple } from '@mdi/js'
import FilterDrawerPanel from './FilterDrawerPanel.vue'
import type { Tag } from '../../../../../shared/types/database-entities'
import { useFilterDrawerBase } from './drawerState'

defineProps<{
  availableTags: Tag[]
}>()

const emit = defineEmits<{
  remove: [tagId: number]
}>()

const { filters } = useFilterDrawerBase()
</script>
