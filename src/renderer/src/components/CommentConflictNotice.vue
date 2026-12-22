<template>
  <v-alert
    type="warning"
    variant="tonal"
    density="compact"
    class="text-body-small my-2"
    data-testid="comment-conflict"
  >
    <div>This comment was changed meanwhile. Your text is not saved. Stored now:</div>
    <div class="stored-text my-1">{{ stored ?? '(no comment)' }}</div>
    <v-btn size="small" variant="text" @click="emit('replace')">Replace with my text</v-btn>
    <v-btn size="small" variant="text" @click="emit('keep')">Keep the stored text</v-btn>
  </v-alert>
</template>

<script setup lang="ts">
/** Shown with the typed text when the stored comment changed while it was edited. */
defineProps<{ stored: string | null }>()
const emit = defineEmits<{ replace: []; keep: [] }>()
</script>

<style scoped>
.stored-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
