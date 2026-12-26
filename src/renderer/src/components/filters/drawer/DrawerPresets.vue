<template>
  <div class="preset-drawer-section px-3 pt-2 pb-1">
    <div class="d-flex align-center mb-1">
      <v-icon size="x-small" class="mr-1 text-medium-emphasis" :icon="mdiBookmarkMultiple" />
      <span class="text-overline text-medium-emphasis">Presets</span>
      <v-spacer />
      <v-btn
        v-if="hasActiveFiltersForSave"
        size="x-small"
        variant="text"
        color="primary"
        density="compact"
        @click="onPresetSave()"
      >
        Save
      </v-btn>
      <IconButton label="Manage presets" :icon="mdiCogOutline" @click="onPresetManage()" />
    </div>
    <div v-if="visiblePresets.length > 0" class="d-flex ga-1 flex-wrap pb-1">
      <v-chip
        v-for="preset in visiblePresets"
        :key="preset.id"
        :color="isPresetActive(preset.id) ? 'primary' : undefined"
        :variant="isPresetActive(preset.id) ? 'flat' : 'outlined'"
        size="small"
        label
        @click="onPresetToggle(preset.id)"
      >
        {{ preset.name }}
        <v-tooltip activator="parent" location="bottom">
          {{ preset.description || 'No description' }}
        </v-tooltip>
      </v-chip>
    </div>
    <v-divider class="mt-1" />
  </div>
</template>

<script setup lang="ts">
/** Filter preset chips of the case and the cohort drawer. */
import { mdiBookmarkMultiple, mdiCogOutline } from '@mdi/js'
import IconButton from '../../common/IconButton.vue'
import { useFilterDrawerBase } from './drawerState'

const {
  visiblePresets,
  isPresetActive,
  onPresetToggle,
  onPresetSave,
  onPresetManage,
  hasActiveFiltersForSave
} = useFilterDrawerBase()
</script>

<style scoped>
.preset-drawer-section {
  background: color-mix(in srgb, rgb(var(--v-theme-surface)) 95%, rgb(var(--v-theme-primary)));
}
</style>
