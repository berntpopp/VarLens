<template>
  <v-alert
    v-if="text"
    :type="databaseStore.drive === 'lost' ? 'error' : 'warning'"
    variant="tonal"
    density="compact"
    class="mx-2 my-1"
    data-testid="drive-notice"
  >
    <!-- Narrow: the details panel may cover the right half. -->
    <div class="drive-notice__content d-flex flex-wrap align-center ga-2">
      <span>{{ text }}</span>
      <v-btn
        size="small"
        variant="outlined"
        data-testid="drive-notice-open-other"
        @click="isDatabaseMenuOpen = true"
      >
        Open another database
      </v-btn>
    </div>
  </v-alert>
</template>

<script setup lang="ts">
/**
 * Says that the drive with the open database does not answer, for as long as that lasts, and
 * keeps the app from ending before everything is saved.
 */
import { computed, onUnmounted, watch } from 'vue'
import { useApiService } from '../composables/useApiService'
import { useCapabilityStore } from '../stores/capabilityStore'
import { isDatabaseMenuOpen, saveBeforeQuit } from '../stores/database-switch'
import { useDatabaseStore } from '../stores/databaseStore'

const emit = defineEmits<{
  /** The same database is there again; what was asked meanwhile has failed. */
  back: []
}>()

const databaseStore = useDatabaseStore()
const capabilities = useCapabilityStore()
const { api } = useApiService()

const text = computed(() => {
  const drive = `The drive with ${databaseStore.currentName || 'the database'}`
  if (databaseStore.drive === 'slow')
    return `${drive} is taking long to answer. VarLens is waiting.`
  if (databaseStore.drive === 'lost') {
    return `${drive} does not answer, so nothing can be loaded or saved now. VarLens carries on by itself when it answers again.`
  }
  return null
})

let unsubscribe: Array<() => void> | undefined
watch(
  () => capabilities.canUse('localDatabaseFiles'),
  (isDesktop) => {
    if (!isDesktop || unsubscribe !== undefined) return
    if (api === undefined) return
    unsubscribe = [
      api.database.onDriveState((state) => void databaseStore.setDrive(state)),
      api.database.onQuit(() => saveBeforeQuit(api))
    ]
  },
  { immediate: true }
)
onUnmounted(() => unsubscribe?.forEach((end) => end()))

watch(
  () => [databaseStore.drive, databaseStore.databaseKey] as const,
  ([drive, key], [driveBefore, keyBefore]) => {
    if (drive === 'answers' && driveBefore === 'lost' && key === keyBefore) emit('back')
  }
)
</script>

<style scoped>
.drive-notice__content {
  max-width: 500px;
}
</style>
