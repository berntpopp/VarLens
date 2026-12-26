<template>
  <v-btn-toggle
    :model-value="modelValue"
    mandatory
    density="compact"
    variant="outlined"
    divided
    class="annotation-scope-toggle"
    role="group"
    aria-label="Annotation scope"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-btn value="case" size="small">
      <v-icon start size="small" :icon="mdiBriefcaseOutline" />
      {{ copy.own }}
      <v-tooltip activator="parent" location="bottom">{{ copy.ownHelp }}</v-tooltip>
    </v-btn>
    <v-btn value="all" size="small">
      <v-icon start size="small" :icon="mdiEarth" />
      All
      <v-tooltip activator="parent" location="bottom">{{ copy.allHelp }}</v-tooltip>
    </v-btn>
  </v-btn-toggle>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { AnnotationScope } from '../../../shared/types/annotations'
import type { FilterView } from '../../../shared/filters/filterDefaults'
import { ANNOTATION_SCOPE_COPY } from '../config/uiCopyConfig'
import { mdiBriefcaseOutline, mdiEarth } from '@mdi/js'

const { modelValue, view = 'case' } = defineProps<{
  modelValue: AnnotationScope
  view?: FilterView
}>()

const copy = computed(() => ANNOTATION_SCOPE_COPY[view])

const emit = defineEmits<{
  'update:modelValue': [value: AnnotationScope]
}>()
</script>

<style scoped>
.annotation-scope-toggle {
  height: 32px;
}
</style>
