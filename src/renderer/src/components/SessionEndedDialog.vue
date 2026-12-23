<template>
  <!-- Fullscreen: what the signed-out user had open is no longer to be seen. -->
  <v-dialog
    v-model="open"
    fullscreen
    persistent
    :transition="false"
    aria-labelledby="session-ended-title"
  >
    <v-card data-testid="session-ended">
      <div class="session-ended__content mx-auto w-100 pa-6">
        <h1 id="session-ended-title" class="text-headline-small mb-4">
          You are no longer signed in
        </h1>
        <p>
          You signed out in another tab, your session expired, or your account was changed. Nothing
          more can be saved from here.
        </p>
        <p class="mt-4 mb-2">
          This was typed here and may not have been saved. Copy it if you still need it:
        </p>
        <v-textarea
          :model-value="typedText"
          aria-label="What may not have been saved"
          variant="outlined"
          density="compact"
          rows="3"
          max-rows="20"
          auto-grow
          readonly
          hide-details
        />
        <v-btn class="mt-4" color="primary" variant="flat" @click="leave">Go to sign-in</v-btn>
      </div>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/**
 * Web only: the session is over (`SESSION_ENDED_DOM_EVENT`). The page is loaded
 * again at once, unless something was typed: then that is shown first.
 */
import { onScopeDispose, ref } from 'vue'
import { SESSION_ENDED_DOM_EVENT } from '../../../shared/ipc/domains/jobs'
import { useTypedText } from '../composables/useTypedText'

const { collect } = useTypedText()
const open = ref(false)
const typedText = ref('')

function onSessionEnded(event: Event): void {
  if (!open.value) {
    typedText.value = collect().join('\n\n')
    open.value = typedText.value !== ''
  }
  if (open.value) event.preventDefault()
}
window.addEventListener(SESSION_ENDED_DOM_EVENT, onSessionEnded)
onScopeDispose(() => window.removeEventListener(SESSION_ENDED_DOM_EVENT, onSessionEnded))

const leave = (): void => window.location.reload()
</script>

<style scoped>
.session-ended__content {
  max-width: 720px;
}
</style>
