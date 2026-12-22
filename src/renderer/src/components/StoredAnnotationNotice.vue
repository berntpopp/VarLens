<template>
  <div
    v-if="state === 'loading'"
    class="d-flex align-center ga-2 text-body-small text-muted py-2"
    role="status"
  >
    <v-progress-circular indeterminate size="16" width="2" />
    Loading the stored annotations…
  </div>
  <v-alert
    v-else-if="state === 'failed'"
    type="error"
    variant="tonal"
    density="compact"
    class="text-body-small my-2"
  >
    The stored annotations could not be loaded, so they cannot be edited yet.
    <template #append>
      <v-btn size="small" variant="text" @click="emit('retry')">Retry</v-btn>
    </template>
  </v-alert>
</template>

<script setup lang="ts">
import type { StoredAnnotationState } from '../composables/useStoredAnnotations'

/** Stands in for an annotation editor until the stored value is known. */
defineProps<{ state: StoredAnnotationState }>()
const emit = defineEmits<{ retry: [] }>()
</script>
