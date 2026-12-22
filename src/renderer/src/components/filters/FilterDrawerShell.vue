<template>
  <!-- disable-route-watcher: every filter click writes the URL query, and a
       temporary drawer otherwise closes on each route change. Escape goes to an
       open menu inside the drawer (e.g. an autocomplete) before the drawer. -->
  <v-navigation-drawer
    :model-value="open"
    location="right"
    temporary
    disable-route-watcher
    :width="drawerWidth"
    :style="{ zIndex: DRAWER_Z_INDEX }"
    aria-label="Filter options"
    @update:model-value="emit('update:open', $event)"
    @keydown.esc="isPopupOpen() || emit('update:open', false)"
  >
    <!-- Left-edge resize handle (none at full width: nothing to resize against) -->
    <div
      v-if="!fullWidth"
      class="filter-drawer-resize-handle"
      @mousedown="startDrawerResize"
      @dblclick="resetWidth"
    />
    <!-- Content mounts on first open: closed, it is off-canvas but would
         otherwise mount every filter panel alongside the variant table. -->
    <v-card v-if="contentMounted" flat class="h-100 d-flex flex-column">
      <!-- Header -->
      <v-toolbar color="transparent" density="compact" flat>
        <v-toolbar-title class="text-body-large font-weight-medium">
          <span ref="titleRef" tabindex="-1">All Filters</span>
        </v-toolbar-title>
        <v-chip
          v-if="activeFilterCount > 0"
          size="small"
          color="primary"
          variant="flat"
          class="mr-2"
        >
          {{ activeFilterCount }}
        </v-chip>
        <v-tooltip location="bottom">
          <template #activator="{ props: tipProps }">
            <v-btn
              :aria-label="allExpanded ? 'Collapse all' : 'Expand all'"
              v-bind="tipProps"
              icon
              size="x-small"
              variant="text"
              @click="allExpanded ? collapseAll() : expandAll()"
            >
              <v-icon
                size="small"
                :icon="allExpanded ? mdiUnfoldLessHorizontal : mdiUnfoldMoreHorizontal"
              />
            </v-btn>
          </template>
          {{ allExpanded ? 'Collapse all' : 'Expand all' }}
        </v-tooltip>
        <v-btn aria-label="Close filters" icon size="small" @click="emit('update:open', false)">
          <v-icon :icon="mdiClose" />
        </v-btn>
      </v-toolbar>
      <v-divider />

      <!-- Scrollable filter groups -->
      <div class="flex-grow-1 overflow-y-auto">
        <slot />
      </div>

      <!-- Footer -->
      <v-divider />
      <div class="pa-3 d-flex justify-space-between">
        <v-btn
          variant="text"
          size="small"
          color="error"
          :disabled="activeFilterCount === 0"
          @click="emit('clear-all')"
        >
          <v-icon start :icon="mdiFilterOff" />
          Clear All
        </v-btn>
        <v-btn variant="text" size="small" @click="emit('update:open', false)"> Done </v-btn>
      </div>
    </v-card>
  </v-navigation-drawer>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useDisplay } from 'vuetify'
import { usePanelResize } from '../../composables/usePanelResize'
import { useMountOnFirstOpen } from '../../composables/useMountOnFirstOpen'
import { usePanelFocus } from '../../composables/usePanelFocus'
import { isPopupOpen } from '../../composables/useTableKeyboardNav'
import {
  FILTER_DRAWER_MAX_WIDTH,
  FILTER_DRAWER_MIN_WIDTH,
  filterDrawerWidth
} from '../../utils/responsive-layout'
import { mdiClose, mdiFilterOff, mdiUnfoldLessHorizontal, mdiUnfoldMoreHorizontal } from '@mdi/js'

// Above the app sidebar and its narrow-viewport scrim (Vuetify layout items sit
// near 1000, earlier items higher) so Close stays reachable; below overlays
// (menus, dialogs: 2000+) opened from inside the drawer.
const DRAWER_Z_INDEX = 1500

const { width: viewportWidth } = useDisplay()

// panelWidth is the stored preference; the viewport only limits what is shown.
const { panelWidth, startResize, resetWidth } = usePanelResize({
  side: 'right',
  storageKey: 'varlens_filter_drawer_width',
  defaultWidth: 300,
  minWidth: FILTER_DRAWER_MIN_WIDTH,
  maxWidth: FILTER_DRAWER_MAX_WIDTH
})
const drawerWidth = computed(() => filterDrawerWidth(panelWidth.value, viewportWidth.value))
const fullWidth = computed(() => drawerWidth.value >= viewportWidth.value)
// Drag from the shown width, not a larger stored preference the viewport caps.
const startDrawerResize = (e: MouseEvent): void => {
  panelWidth.value = drawerWidth.value
  startResize(e)
}

const props = defineProps<{
  open: boolean
  activeFilterCount: number
  expandedPanels: string[]
  allPanelValues: string[]
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  'update:expandedPanels': [value: string[]]
  'clear-all': []
}>()

const contentMounted = useMountOnFirstOpen(() => props.open)
const titleRef = ref<HTMLElement | null>(null)
usePanelFocus(() => props.open, titleRef)

const allExpanded = computed(
  () =>
    props.allPanelValues.length > 0 && props.expandedPanels.length === props.allPanelValues.length
)

const expandAll = (): void => {
  emit('update:expandedPanels', [...props.allPanelValues])
}

const collapseAll = (): void => {
  emit('update:expandedPanels', [])
}
</script>

<style scoped>
:deep(.v-expansion-panel-title) {
  min-height: 36px !important;
  padding: 8px 12px;
}

:deep(.v-expansion-panel-text__wrapper) {
  padding: 8px 12px 12px;
}

.filter-drawer-resize-handle {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 10;
  transition: background-color 0.15s ease;
}

.filter-drawer-resize-handle:hover {
  background-color: color-mix(in srgb, rgb(var(--v-theme-primary)) 20%, transparent);
}
</style>
