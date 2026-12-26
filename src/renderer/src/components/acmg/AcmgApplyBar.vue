<template>
  <div
    class="acmg-apply-bar mt-3 pa-2"
    role="region"
    aria-label="Unsaved ACMG changes"
    data-testid="acmg-apply-bar"
  >
    <div class="d-flex align-center flex-wrap ga-2">
      <span class="text-body-small flex-grow-1">
        <strong>Unsaved:</strong> {{ summary }}
        <span v-if="classChange !== null" class="d-block" data-testid="acmg-class-change">
          {{ classChange }}
        </span>
      </span>
      <v-btn size="small" variant="text" data-testid="acmg-discard" @click="emit('discard')">
        {{ conflict === null ? 'Discard' : 'Keep what is stored' }}
      </v-btn>
      <v-btn
        size="small"
        color="primary"
        variant="flat"
        data-testid="acmg-apply"
        :disabled="incomplete || conflict !== null"
        @click="emit('apply')"
      >
        Apply classification
      </v-btn>
    </div>
    <!-- Below, with a button of its own: a click aimed at Apply must not replace anything. -->
    <div v-if="conflict !== null" class="d-flex align-center flex-wrap ga-2 mt-2">
      <strong
        v-take-lost-focus
        class="text-body-small flex-grow-1"
        role="alert"
        data-testid="acmg-conflict"
      >
        {{ conflict }}
      </strong>
      <v-btn
        size="small"
        color="primary"
        variant="outlined"
        data-testid="acmg-replace"
        :disabled="incomplete || !canReplace"
        @click="emit('replace')"
      >
        Replace with mine
      </v-btn>
    </div>
  </div>
</template>

<script setup lang="ts">
/** The confirm step of an ACMG draft, and of one whose variant was changed meanwhile. */
import { vTakeLostFocus } from '../../composables/lost-focus'

defineProps<{
  summary: string
  classChange: string | null
  /** What applying the draft would replace unseen, in words; null when nothing. */
  conflict: string | null
  /** The conflict could be read by now. */
  canReplace: boolean
  /** Something is still missing, e.g. the reason for an override. */
  incomplete: boolean
}>()
const emit = defineEmits<{ apply: []; replace: []; discard: [] }>()
</script>

<style scoped>
.acmg-apply-bar {
  border: 1px solid rgb(var(--v-theme-primary));
  border-radius: 4px;
  background: color-mix(in srgb, rgb(var(--v-theme-primary)) 8%, rgb(var(--v-theme-surface)));
}
</style>
