<script setup lang="ts">
/**
 * Another user or tab changed annotations that this list is filtered or ordered
 * by (`useChangesElsewhere`). It stands in the table's footer, so that no row
 * moves under the pointer when it appears.
 */
import { mdiRefresh } from '@mdi/js'
import { CHANGED_ELSEWHERE_COPY } from '../../config/uiCopyConfig'

defineProps<{ outOfDate: boolean }>()
defineEmits<{ refresh: [] }>()
</script>

<template>
  <div class="changed-elsewhere text-caption" role="status" aria-live="polite">
    <template v-if="outOfDate">
      <span>{{ CHANGED_ELSEWHERE_COPY.list }}</span>
      <v-btn
        variant="text"
        size="small"
        color="primary"
        :prepend-icon="mdiRefresh"
        data-testid="changed-elsewhere-refresh"
        @click="$emit('refresh')"
      >
        {{ CHANGED_ELSEWHERE_COPY.refresh }}
      </v-btn>
    </template>
  </div>
</template>

<style scoped>
.changed-elsewhere {
  flex: 1 1 0;
  min-width: 0;
  padding-inline: 10px;
}
</style>
