import { ref, computed, readonly } from 'vue'
import { asRead, createReadValue, withRow } from './read-values'
import { useApiService } from './useApiService'
import { logService } from '../services/LogService'
import { isIpcError, unwrapIpcResult } from '../../../shared/types/errors'
import type { UnfinishedFamilyMember } from '../../../shared/ipc/domains/analysis-groups'
import { isTrioMode } from '../../../shared/types/inheritance'

interface AnalysisGroupOption {
  id: number
  name: string
  group_type: string
  updated_at: number
  unfinished_members?: UnfinishedFamilyMember[]
}

const groups = ref<AnalysisGroupOption[]>([])
const readGroups = createReadValue<AnalysisGroupOption[]>()
/** The user stored this family. */
export const ownFamily = (saved: AnalysisGroupOption): void =>
  readGroups.own(withRow(saved.id, saved))
/** A family of the list as the user can have read it: without what others changed just now. */
export const familyAsRead = (group: AnalysisGroupOption): AnalysisGroupOption =>
  asRead(readGroups.read(), group)
/** The list was read from the open database (`[]` means "none"). */
const loaded = ref(false)
const loading = ref(false)
let loadSeq = 0

/** Clear shared analysis-group state on database switch (or tests). */
export function resetAnalysisGroupsState(): void {
  loadSeq++
  loaded.value = false
  groups.value = []
  readGroups.forget()
  loading.value = false
}

/**
 * Counts edits to families. A segregation filter names at most the id of a family,
 * so new members leave the filter as it was; both tables add this to their query
 * key, like `usePanelRevision` for the genes of a panel.
 */
const revision = ref(0)
export const familyRevision = readonly(revision)

/** Call after a family was created, edited or deleted. */
export function bumpFamilyRevision(): void {
  revision.value++
}

/** Key part for a query with these inheritance modes; constant when none needs a family. */
export function familyRevisionKey(modes: readonly string[] | undefined): number {
  return modes?.some(isTrioMode) === true ? revision.value : 0
}

export interface FamilyImportChange {
  familyId: number
  /** A member is incomplete now; false: all are complete again. */
  isUnfinished: boolean
}

/**
 * Set each time the list is read: the families for which a member's import began or
 * ended since it was read before. Segregation filters judge a family only while all
 * its members are complete.
 */
const importChanges = ref<FamilyImportChange[]>([])
export const familyImportChanges = readonly(importChanges)

const unfinishedOf = (group: AnalysisGroupOption | undefined): string =>
  JSON.stringify(group?.unfinished_members ?? [])

export function useAnalysisGroups() {
  const { api } = useApiService()

  async function loadGroups(): Promise<void> {
    if (!api) return
    const seq = ++loadSeq
    loading.value = true
    try {
      const result = unwrapIpcResult(await api.analysisGroups.list()) as AnalysisGroupOption[]
      if (seq !== loadSeq) return
      const before = new Map(groups.value.map((group) => [group.id, group]))
      loaded.value = true
      groups.value = result
      readGroups.show(result)
      const changed = result.filter(
        (group) =>
          before.has(group.id) && unfinishedOf(before.get(group.id)) !== unfinishedOf(group)
      )
      importChanges.value = changed.map((group) => ({
        familyId: group.id,
        isUnfinished: (group.unfinished_members?.length ?? 0) > 0
      }))
    } catch (error) {
      if (seq !== loadSeq) return
      const message =
        error instanceof Error
          ? error.message
          : isIpcError(error)
            ? (error.userMessage ?? error.message)
            : String(error)
      logService.error(`Failed to load analysis groups: ${message}`, 'useAnalysisGroups')
      loaded.value = false
      groups.value = []
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  }

  const groupOptions = computed(() => groups.value.map((g) => ({ title: g.name, value: g.id })))

  return { groups, loaded, loading, loadGroups, groupOptions }
}
