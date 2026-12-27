import { watch } from 'vue'

import { useDatabaseStore } from '../stores/databaseStore'

/** Calls back when another database was opened, not when the first one becomes known at startup. */
export function onDatabaseSwitch(callback: () => void): void {
  const databaseStore = useDatabaseStore()
  watch(
    () => databaseStore.revision,
    (_revision, before) => {
      if (before > 0) callback()
    }
  )
}
