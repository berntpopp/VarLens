<template>
  <v-snackbar
    v-model="snackbar"
    class="app-snackbar"
    :color="color"
    :timeout="timeout"
    location="bottom right"
  >
    {{ message }}
    <template #actions>
      <v-btn v-if="actionText" variant="text" @click="handleAction">{{ actionText }}</v-btn>
      <v-btn variant="text" @click="snackbar = false">Close</v-btn>
    </template>
  </v-snackbar>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { APP_CONFIG } from '../../../shared/config'
import { isFromOtherDatabase } from '../utils/ipc-result'

const snackbar = ref(false)
const message = ref('')
const color = ref<'success' | 'error'>('success')
const timeout = ref<number>(APP_CONFIG.SNACKBAR_SUCCESS_MS)
const actionText = ref<string | null>(null)
const actionCallback = ref<(() => void) | null>(null)

interface ShowOptions {
  action?: {
    text: string
    callback: () => void
  }
  timeout?: number
}

/** An error stays this long before a success message may take its place. */
const MIN_ERROR_MS = 2500
let errorShownUntil = 0
let nextMessage: ReturnType<typeof setTimeout> | undefined

const show = (msg: string, type: 'success' | 'error' = 'success', options?: ShowOptions): void => {
  if (isFromOtherDatabase(msg)) return // of a view that is gone
  clearTimeout(nextMessage)
  const now = Date.now()
  if (type === 'error') errorShownUntil = now + MIN_ERROR_MS
  else if (snackbar.value && now < errorShownUntil) {
    nextMessage = setTimeout(() => show(msg, type, options), errorShownUntil - now)
    return
  }
  message.value = msg
  color.value = type
  timeout.value =
    options?.timeout ??
    (type === 'error' ? APP_CONFIG.SNACKBAR_ERROR_MS : APP_CONFIG.SNACKBAR_SUCCESS_MS)
  actionText.value = options?.action?.text ?? null
  actionCallback.value = options?.action?.callback ?? null
  snackbar.value = true
}

onBeforeUnmount(() => clearTimeout(nextMessage))

const handleAction = (): void => {
  // Closed first: the action may show the next message.
  snackbar.value = false
  actionCallback.value?.()
}

defineExpose({ show })
</script>

<style>
/* Above the bar of bulk actions, or it covers "Clear selection". */
body:has(.bulk-triage-action-bar) .app-snackbar .v-snackbar__wrapper {
  margin-bottom: 5rem;
}
@media (max-width: 660px) {
  /* There the bar takes two or three lines. */
  body:has(.bulk-triage-action-bar) .app-snackbar .v-snackbar__wrapper {
    margin-bottom: 9rem;
  }
}
</style>
