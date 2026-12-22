/**
 * Sets ACMG classes, with an undo snackbar.
 *
 * Each setter reads the previous state (loading it when it is not known),
 * writes, then shows "Classified as …" with an Undo that restores the exact
 * previous class (and evidence, when the change carried evidence). While the
 * previous state is unknown nothing is written: "not loaded" is not "not
 * classified", and the pick would replace a stored class the user never saw.
 *
 * The row is fixed at the click, so the write and its Undo reach that row
 * whatever case, build or tab is open once they are sent. They only stop at
 * another database, where the same ids name other variants.
 */
import { inject } from 'vue'
import {
  ACMG_EVIDENCE_LOCK_HINT,
  type AcmgClassification
} from '../../../shared/config/domain.config'
import { useAnnotationSaver, type UseAnnotationsOptions } from './useAnnotations'
import {
  caseRow,
  databaseSession,
  globalRow,
  readAnnotation,
  type AnnotationRowRef
} from './annotation-cache'
import { buildGetter, getUserName } from './annotation-scope'
import { useApiService } from './useApiService'
import { ensureStoredAnnotation } from './useStoredAnnotation'
import { AppStateKey } from './useAppState'
import { hasDecidingAcmgEvidence, planAcmgUndo, type AcmgState } from '../utils/acmg/acmg-undo'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'

const UNDO_SNACKBAR_MS = 8000
const NOT_LOADED =
  'The stored ACMG classification could not be loaded, so it was not changed. Try again.'
const OTHER_DATABASE = 'Not changed: another database is open now.'

type Locus = [chr: string, pos: number, ref: string, alt: string]

export function useAcmgUndo(options: UseAnnotationsOptions = {}) {
  const { api } = useApiService()
  const save = useAnnotationSaver()
  const build = buildGetter(options)
  const appState = inject(AppStateKey, null)

  /** Tells why nothing was written; `null` reads as "no previous state, do not write". */
  function refuse(message: string): null {
    appState?.showSnack(message, 'error')
    return null
  }

  /**
   * The state a write is about to replace. Null (after telling the user) when
   * it stays unknown, or when a class without evidence would contradict stored
   * evidence that was not loaded yet when the class was offered.
   */
  async function readPrevious(
    row: AnnotationRowRef,
    withEvidence: boolean
  ): Promise<AcmgState | null> {
    const session = databaseSession()
    const isKnown = await ensureStoredAnnotation(api, row)
    if (databaseSession() !== session) return refuse(OTHER_DATABASE)
    if (!isKnown) return refuse(NOT_LOADED)
    const stored = readAnnotation(row)
    const evidenceJson = stored?.acmg_evidence ?? null
    if (!withEvidence && hasDecidingAcmgEvidence(evidenceJson)) {
      return refuse(ACMG_EVIDENCE_LOCK_HINT)
    }
    return {
      classification: stored?.acmg_classification ?? null,
      ...(withEvidence ? { evidenceJson } : {})
    }
  }

  function write(row: AnnotationRowRef | null, state: AcmgState): Promise<boolean> {
    const { classification, evidenceJson } = state
    return save(
      row,
      {
        acmg_classification: classification,
        ...(evidenceJson === undefined
          ? {}
          : { acmg_evidence: evidenceJson, user_name: getUserName() })
      },
      'ACMG classification'
    )
  }

  function offerUndo(row: AnnotationRowRef, previous: AcmgState, next: AcmgState): void {
    if (appState === null) return
    const plan = planAcmgUndo(previous, next)
    if (plan === null) return
    const session = databaseSession()
    const undo = async (): Promise<void> => {
      if (databaseSession() !== session) return appState.showSnack(OTHER_DATABASE, 'error')
      // A failed undo was taken back and reported.
      if (await write(row, plan.restore)) appState.showSnack('ACMG change undone', 'info')
    }
    appState.showSnack(plan.message, 'success', {
      timeout: UNDO_SNACKBAR_MS,
      action: {
        text: 'Undo',
        callback: () => {
          undo().catch((e: unknown) => {
            logService.error('ACMG undo failed: ' + formatError(e), 'acmg')
            appState.showSnack('Could not undo the ACMG change', 'error')
          })
        }
      }
    })
  }

  async function classify(row: AnnotationRowRef | null, next: AcmgState): Promise<boolean> {
    if (row === null) return write(row, next) // unknown build: refused there
    const previous = await readPrevious(row, next.evidenceJson !== undefined)
    // Nothing was saved (taken back and reported): no success message, no Undo.
    if (previous === null || !(await write(row, next))) return false
    // A later change is already shown (bulk triage, say): Undo would take that one back.
    const shown = readAnnotation(row)?.acmg_classification ?? null
    if (shown === next.classification) offerUndo(row, previous, next)
    return true
  }

  return {
    setAcmgClassification: (
      caseId: number,
      variantId: number,
      ...[chr, pos, ref, alt, classification]: [...Locus, AcmgClassification | null]
    ): Promise<boolean> =>
      classify(caseRow(caseId, variantId, { chr, pos, ref, alt }), { classification }),

    setGlobalAcmgClassification: (
      ...[chr, pos, ref, alt, classification]: [...Locus, AcmgClassification | null]
    ): Promise<boolean> => classify(globalRow(build(), { chr, pos, ref, alt }), { classification }),

    setAcmgClassificationWithEvidence: (
      caseId: number,
      variantId: number,
      ...[chr, pos, ref, alt, classification, evidenceJson]: [
        ...Locus,
        AcmgClassification | null,
        string | null
      ]
    ): Promise<boolean> =>
      classify(caseRow(caseId, variantId, { chr, pos, ref, alt }), {
        classification,
        evidenceJson
      }),

    setGlobalAcmgClassificationWithEvidence: (
      ...[chr, pos, ref, alt, classification, evidenceJson]: [
        ...Locus,
        AcmgClassification | null,
        string | null
      ]
    ): Promise<boolean> =>
      classify(globalRow(build(), { chr, pos, ref, alt }), { classification, evidenceJson })
  }
}
