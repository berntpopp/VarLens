<template>
  <v-dialog v-model="open" max-width="500" persistent>
    <v-card>
      <v-card-title>Case deleted</v-card-title>
      <v-card-text>
        <p>
          The case <strong>{{ caseName }}</strong> was deleted or replaced elsewhere while you had
          it open, so it was closed. Changes to it that you had not saved could not be kept.
        </p>
        <template v-if="typedText !== ''">
          <p class="mt-4 mb-2">This was not saved. Copy it if you still need it:</p>
          <v-textarea
            :model-value="typedText"
            aria-label="What was not saved"
            variant="outlined"
            density="compact"
            rows="3"
            max-rows="12"
            auto-grow
            readonly
            hide-details
          />
        </template>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn color="primary" variant="flat" @click="open = false">OK</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
/**
 * Closes the open case once it is no longer in the database (deleted by
 * another session, or overwritten by an import) and says so.
 */
import { onUnmounted, ref, watch } from 'vue'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { useApiService } from '../composables/useApiService'
import { useAppState } from '../composables/useAppState'
import { useStoredCasesChanged } from '../composables/useStoredCasesChanged'
import { useTypedText } from '../composables/useTypedText'
import { openDatabaseCheck } from '../stores/databaseStore'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'

/** An import of this session that replaces the open case selects the new one within this time. */
const REPLACED_GRACE_MS = 1000

const appState = useAppState()
const { selectedCaseId, selectedCaseName, activeTab } = appState
const { api } = useApiService()
const { closeAndCollect } = useTypedText()

const open = ref(false)
const caseName = ref('')
const typedText = ref('')
let graceTimer: ReturnType<typeof setTimeout> | undefined

/** The open case; in the cohort view it is out of sight, and closing it would close the panel there. */
const openCaseId = (): number | null => (activeTab.value === 'case' ? selectedCaseId.value : null)

async function checkOpenCase(): Promise<void> {
  const id = openCaseId()
  if (!api || id === null) return
  const isSameDatabase = openDatabaseCheck()
  try {
    const stored = unwrapIpcResult(await api.cases.list())
    if (!isSameDatabase()) return
    if (stored.some((c) => c.id === id)) return
  } catch (e) {
    // Unknown is not deleted: the next change asks again.
    logService.warn('Failed to check the open case: ' + formatError(e), 'case-deleted')
    return
  }
  clearTimeout(graceTimer)
  graceTimer = setTimeout(() => {
    if (openCaseId() === id) void closeDeletedCase()
  }, REPLACED_GRACE_MS)
}

async function closeDeletedCase(): Promise<void> {
  const name = selectedCaseName.value
  const texts = await closeAndCollect(() => {
    // No prompt: a draft cannot be written to a case that is gone.
    appState.closePanelWithoutAsking()
    appState.resetCaseContext()
  })
  caseName.value = name
  typedText.value = texts.join('\n\n')
  open.value = true
}

useStoredCasesChanged(() => void checkOpenCase())
// Back from the cohort view: the case may have been deleted meanwhile.
watch(activeTab, (tab) => {
  if (tab === 'case') void checkOpenCase()
})
onUnmounted(() => clearTimeout(graceTimer))
</script>
