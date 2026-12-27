<template>
  <v-alert
    v-take-lost-focus
    type="warning"
    variant="tonal"
    density="compact"
    class="text-body-small my-2"
    data-testid="comment-conflict"
  >
    <div>
      {{
        isComment ? 'This comment was changed meanwhile.' : `The stored ${what} changed meanwhile.`
      }}
      Your {{ entry }} is not saved. Stored now:
    </div>
    <div class="stored-text my-1">{{ stored ?? `(no ${what})` }}</div>
    <v-btn size="small" variant="text" :disabled="!isRead" @click="emit('replace')">
      Replace with my {{ entry }}
    </v-btn>
    <v-btn size="small" variant="text" :disabled="!isRead" @click="emit('keep')">
      Keep the stored {{ entry }}
    </v-btn>
  </v-alert>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { vTakeLostFocus } from '../composables/lost-focus'
import { useReadPause } from '../composables/useReadPause'

/** Shown with the typed text when the stored comment, or `what`, changed while it was edited. */
const props = withDefaults(defineProps<{ stored: string | null; what?: string }>(), {
  what: 'comment'
})
const isComment = computed(() => props.what === 'comment')
const entry = computed(() => (isComment.value ? 'text' : 'value'))
const emit = defineEmits<{ replace: []; keep: [] }>()
const isRead = useReadPause(() => props.stored ?? '')
</script>

<style scoped>
.stored-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
