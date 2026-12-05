import { ref, computed } from 'vue'
import { useApiService } from './useApiService'
import { logService } from '../services/LogService'
import { isIpcError, unwrapIpcResult } from '../../../shared/types/errors'

interface AnalysisGroupOption {
  id: number
  name: string
  group_type: string
}

const groups = ref<AnalysisGroupOption[]>([])
const loading = ref(false)
let loadSeq = 0

/** Clear shared analysis-group state on database switch (or tests). */
export function resetAnalysisGroupsState(): void {
  loadSeq++
  groups.value = []
  loading.value = false
}

export function useAnalysisGroups() {
  const { api } = useApiService()

  async function loadGroups(): Promise<void> {
    if (!api) return
    const seq = ++loadSeq
    loading.value = true
    try {
      const result = unwrapIpcResult(await api.analysisGroups.list()) as AnalysisGroupOption[]
      if (seq !== loadSeq) return
      groups.value = result
    } catch (error) {
      if (seq !== loadSeq) return
      const message =
        error instanceof Error
          ? error.message
          : isIpcError(error)
            ? (error.userMessage ?? error.message)
            : String(error)
      logService.error(`Failed to load analysis groups: ${message}`, 'useAnalysisGroups')
      groups.value = []
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  }

  const groupOptions = computed(() => groups.value.map((g) => ({ title: g.name, value: g.id })))

  return { groups, loading, loadGroups, groupOptions }
}
