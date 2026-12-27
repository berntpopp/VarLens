/**
 * Web mode: what is known about a case (metadata, HPO terms, groups, comments,
 * metrics, data info), or a definition that cases share (gene panels, gene
 * lists, region files, families, filter presets), and was changed in another
 * tab, in another browser or by another user is announced by the server
 * (`CaseChangeEvent`). What is on screen is read again, the rest is forgotten,
 * so that opening a case never shows what it was before. Lists filtered by a
 * panel or a family are a matter of their own: `useChangesElsewhere`.
 *
 * As with annotations, one browser reads once for many changes, and not all
 * browsers read in the same instant.
 */
import { onMounted, onUnmounted } from 'vue'
import { ANY_CASE_CHANGED, type CaseChangeEvent } from '../../../shared/types/case-events'
import { readChangedCaseData, readChangedCases } from '../queries/cases'
import { isWebRuntime } from '../utils/runtime-mode'
import { spreadDelay } from '../utils/spreadDelay'
import { onElsewhere, useAnnotationEvents } from './useAnnotationEvents'
import { useAnalysisGroups } from './useAnalysisGroups'
import { useApiService } from './useApiService'
import { useCaseMetadata } from './useCaseMetadata'
import { readChangedPresets } from './useFilterPresetStore'
import { usePanelManager } from './usePanelManager'
import { notifyPhenotypeChanged } from './phenotypeChanges'
import { useStoredCasesChanged } from './useStoredCasesChanged'

const GATHER_MS = 400

type Kind = CaseChangeEvent['kind']

/** The change is, or could be, one of these. */
export const isOneOf = ({ kind }: CaseChangeEvent, ...kinds: Kind[]): boolean =>
  kind === 'any' || kinds.includes(kind)

/** Calls `read` a moment after changes made elsewhere, once for all of them. */
export function useCaseChanges(
  read: (changes: CaseChangeEvent[]) => void,
  gatherMs = GATHER_MS
): void {
  const { api } = useApiService()
  const changes = new Map<string, CaseChangeEvent>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined

  function readAll(): void {
    timer = undefined
    const all = [...changes.values()]
    changes.clear()
    read(all)
  }
  onMounted(() => {
    unsubscribe = onElsewhere(api?.caseMetadata?.onChanged, ANY_CASE_CHANGED, (event) => {
      changes.set(`${event.caseId}:${event.kind}:${event.id}`, event)
      timer ??= setTimeout(readAll, spreadDelay(gatherMs))
    })
  })
  onUnmounted(() => {
    unsubscribe?.()
    clearTimeout(timer)
  })
}

export function useCaseEvents(): void {
  const { readChangedMetadata, loadCohortGroups } = useCaseMetadata()
  const { loaded: arePanelsLoaded, loadPanels } = usePanelManager()
  const { loaded: areFamiliesLoaded, loadGroups } = useAnalysisGroups()

  function readAgain(change: CaseChangeEvent): void {
    const { caseId } = change
    if (isOneOf(change, 'metadata', 'sex', 'hpo', 'cohorts', 'cohort-list')) {
      readChangedMetadata(caseId)
    }
    if (isOneOf(change, 'cohort-list')) void loadCohortGroups()
    if (isOneOf(change, 'comments')) readChangedCaseData(caseId, 'comments')
    if (isOneOf(change, 'metrics')) readChangedCaseData(caseId, 'metrics')
    // A case's data info names a gene list and a region file.
    if (isOneOf(change, 'data-info', 'gene-lists', 'region-files')) {
      readChangedCaseData(caseId, 'data-info')
    }
    if (isOneOf(change, 'panels') && arePanelsLoaded.value) void loadPanels()
    if (isOneOf(change, 'families') && areFamiliesLoaded.value) void loadGroups()
    if (isOneOf(change, 'presets')) void readChangedPresets()
    if (isOneOf(change, 'sex')) notifyPhenotypeChanged(caseId, 'sex', true)
    else if (change.kind === 'hpo') notifyPhenotypeChanged(caseId, 'hpo', true)
    if (change.kind === 'any') readChangedCases()
  }

  useCaseChanges((changes) => {
    // A family is saved in several steps; whatever its id, a list is read once.
    const byKind = new Map(changes.map((change) => [`${change.caseId}:${change.kind}`, change]))
    byKind.forEach(readAgain)
  })
  // Cases were imported or deleted, by anyone.
  useStoredCasesChanged(() => {
    if (isWebRuntime()) readChangedCases()
    // A family with a member that is not completely imported is not judged.
    if (areFamiliesLoaded.value) void loadGroups()
  })
}

/** For the app: follows everything that others change. */
export function useEventsElsewhere(): void {
  useAnnotationEvents()
  useCaseEvents()
}
