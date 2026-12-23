<template>
  <!-- A native modal dialog: it stays usable while the rest of the page is locked. -->
  <dialog
    v-if="step"
    ref="dialogRef"
    class="database-switch-dialog"
    aria-labelledby="database-switch-title"
    data-testid="database-switch-dialog"
    @cancel.prevent="step.stay()"
  >
    <v-card>
      <v-card-title id="database-switch-title" class="text-wrap">{{ title }}</v-card-title>
      <v-card-text>
        <template v-if="step.kind === 'losing'">
          <p>Not saved, and lost if you open {{ step.database }} now:</p>
          <ul class="pl-6 my-2" data-testid="database-switch-unsaved">
            <li v-for="what in step.unsaved" :key="what">{{ what }}</li>
          </ul>
        </template>
        <template v-else>
          <v-progress-linear indeterminate class="mb-4" aria-label="Waiting" />
          <p v-if="step.kind === 'saving'">Your last change is being saved first.</p>
          <p v-else>
            This can take a while: the file may be on a slow or disconnected drive, the database
            server may not answer, or another program may be updating this database. If you do not
            wait, the current database stays open.
          </p>
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          v-if="step.kind === 'losing'"
          color="error"
          variant="text"
          data-testid="database-switch-go-on"
          @click="step.goOn()"
        >
          Open anyway
        </v-btn>
        <v-btn
          autofocus
          color="primary"
          variant="flat"
          data-testid="database-switch-stay"
          @click="step.stay()"
        >
          {{ step.kind === 'losing' ? 'Stay here' : 'Cancel' }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { switchStep } from '../stores/database-switch'

/** Most switches take less: nothing flashes up for them. */
const SHOW_AFTER_MS = 1000

const dialogRef = ref<HTMLDialogElement | null>(null)
const isDue = ref(false)
const step = computed(() =>
  isDue.value || switchStep.value?.kind === 'losing' ? switchStep.value : null
)
const title = computed(() =>
  step.value?.kind === 'losing' ? 'Unsaved changes' : `Opening ${step.value?.database ?? ''}…`
)

let timer: ReturnType<typeof setTimeout> | undefined
watch(
  () => switchStep.value?.kind,
  (kind, before) => {
    if (kind === 'opening' && before === 'saving') return // one wait for the user
    clearTimeout(timer)
    isDue.value = false
    if (kind !== undefined) timer = setTimeout(() => (isDue.value = true), SHOW_AFTER_MS)
  },
  { immediate: true }
)
onUnmounted(() => clearTimeout(timer))

watch(
  () => step.value !== null,
  async (isShown) => {
    await nextTick()
    if (isShown && dialogRef.value?.open === false) dialogRef.value.showModal()
  }
)
</script>

<style scoped>
.database-switch-dialog {
  width: min(480px, calc(100vw - 32px));
  margin: auto;
  padding: 0;
  border: 0;
  background: transparent;
}

.database-switch-dialog::backdrop {
  background: rgb(0 0 0 / 32%);
}
</style>
