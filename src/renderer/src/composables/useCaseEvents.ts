/**
 * Web mode: what is known about a case (metadata, HPO terms, groups, comments,
 * metrics, data info) and was changed in another tab, in another browser or by
 * another user is announced by the server (`CaseChangeEvent`). What is on
 * screen is read again, the rest is forgotten, so that opening a case never
 * shows what it was before.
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
import { useApiService } from './useApiService'
import { useCaseMetadata } from './useCaseMetadata'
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
      changes.set(`${event.caseId}:${event.kind}`, event)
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

  function readAgain(change: CaseChangeEvent): void {
    const { caseId } = change
    if (isOneOf(change, 'metadata', 'sex', 'hpo', 'cohorts', 'cohort-list')) {
      readChangedMetadata(caseId)
    }
    if (isOneOf(change, 'cohort-list')) void loadCohortGroups()
    if (isOneOf(change, 'comments')) readChangedCaseData(caseId, 'comments')
    if (isOneOf(change, 'metrics')) readChangedCaseData(caseId, 'metrics')
    if (isOneOf(change, 'data-info')) readChangedCaseData(caseId, 'data-info')
    if (isOneOf(change, 'sex')) notifyPhenotypeChanged(caseId, 'sex', true)
    else if (change.kind === 'hpo') notifyPhenotypeChanged(caseId, 'hpo', true)
    if (change.kind === 'any') readChangedCases()
  }

  useCaseChanges((changes) => changes.forEach(readAgain))
  // Cases were imported or deleted, by anyone.
  useStoredCasesChanged(() => {
    if (isWebRuntime()) readChangedCases()
  })
}

/** For the app: follows everything that others change. */
export function useEventsElsewhere(): void {
  useAnnotationEvents()
  useCaseEvents()
}
