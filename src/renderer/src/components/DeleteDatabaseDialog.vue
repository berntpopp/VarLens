<template>
  <!-- Nobody can stop a deletion that has begun, so nothing looks as if it could. -->
  <v-dialog v-model="isOpen" max-width="440" :persistent="isDeleting">
    <v-card data-testid="delete-database-dialog">
      <v-card-title>Delete Database</v-card-title>
      <v-card-text aria-live="polite">
        <template v-if="isDeleting">
          Deleting <strong>{{ database?.name }}</strong>. If VarLens is still working on this file,
          it finishes that first.
          <v-progress-linear indeterminate color="error" class="mt-4" aria-label="Deleting" />
        </template>
        <v-alert v-else-if="error !== null" type="error" variant="tonal">
          <strong>{{ database?.name }}</strong>: {{ error }}
        </v-alert>
        <template v-else>
          Permanently delete <strong>{{ database?.name }}</strong> from disk? This cannot be undone.
        </template>
      </v-card-text>
      <v-card-actions v-if="!isDeleting">
        <v-spacer />
        <v-btn @click="isOpen = false">{{ error === null ? 'Cancel' : 'Close' }}</v-btn>
        <v-btn color="error" variant="elevated" @click="confirmDelete">
          {{ error === null ? 'Delete' : 'Try again' }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import type { RecentDatabase } from '../../../shared/types/api'
import { useApiService } from '../composables/useApiService'
import { useCapabilityStore } from '../stores/capabilityStore'
import { useDatabaseStore } from '../stores/databaseStore'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { formatError } from '../utils/ipc-result'

const databaseStore = useDatabaseStore()
const capabilityStore = useCapabilityStore()
const { api } = useApiService()

const isOpen = ref(false)
const isDeleting = ref(false)
const error = ref<string | null>(null)
const database = ref<RecentDatabase | null>(null)

function show(db: RecentDatabase): void {
  if (!capabilityStore.canUse('localDatabaseFiles')) return
  database.value = db
  error.value = null
  isDeleting.value = false
  isOpen.value = true
}

async function confirmDelete(): Promise<void> {
  if (!api || database.value === null || isDeleting.value) return
  isDeleting.value = true
  error.value = null
  try {
    unwrapIpcResult(await api.database.deleteFile(database.value.path))
    isOpen.value = false
    await databaseStore.fetchRecent()
  } catch (e) {
    error.value = formatError(e)
    isDeleting.value = false
  }
}

defineExpose({ show })
</script>
