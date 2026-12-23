<template>
  <div class="annotation-hint-bar">
    <v-icon size="small" class="mr-1" :icon="mdiInformationOutline" />
    <span class="text-body-small">
      {{
        scope === 'all'
          ? 'No variants match the annotation filter. This includes global annotations from other cases.'
          : 'No variants match the annotation filter. Star or comment on variants first, then filter.'
      }}
    </span>
  </div>
</template>

<script setup lang="ts">
import { mdiInformationOutline } from '@mdi/js'
import type { AnnotationScope } from '../../../shared/types/annotations'

defineProps<{ scope: AnnotationScope }>()
</script>

<style scoped>
.annotation-hint-bar {
  display: flex;
  align-items: center;
  padding: 6px 16px;
  background: color-mix(in srgb, rgb(var(--v-theme-warning)) 8%, transparent);
  border-top: 1px solid rgba(var(--v-border-color), 0.08);
  color: color-mix(in srgb, rgb(var(--v-theme-on-surface)) 70%, transparent);
}
</style>
