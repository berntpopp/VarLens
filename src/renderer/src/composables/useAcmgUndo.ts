/**
 * ACMG classification setters with an undo snackbar.
 *
 * Drop-in replacements for the four `useAnnotations` ACMG setters (same
 * signatures; a failed write resolves `false` and offers nothing). Each
 * captures the previous state (loading it when it is not cached), performs the
 * write, then shows "Classified as …" with an Undo action that restores the
 * exact previous classification (and evidence, when the change carried
 * evidence). While the previous state is unknown nothing is written: "not
 * loaded" is not "not classified", and the pick would replace a stored class
 * the user never saw.
 * Undo uses the raw setters, so undoing never stacks another undo.
 */
import { inject } from 'vue'
import {
  ACMG_EVIDENCE_LOCK_HINT,
  type AcmgClassification
} from '../../../shared/config/domain.config'
import { useAnnotations, type UseAnnotationsOptions } from './useAnnotations'
import { getPerCaseByVariantId, variantKey } from './annotation-cache'
import { ensureStoredAnnotations, type StoredAnnotationTarget } from './useStoredAnnotations'
import { AppStateKey } from './useAppState'
import { hasDecidingAcmgEvidence, planAcmgUndo, type AcmgState } from '../utils/acmg/acmg-undo'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'

const UNDO_SNACKBAR_MS = 8000
const NOT_LOADED =
  'The stored ACMG classification could not be loaded, so it was not changed. Try again.'

type Locus = [chr: string, pos: number, ref: string, alt: string]

export function useAcmgUndo(options: UseAnnotationsOptions = {}) {
  const annotations = useAnnotations(options)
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
  async function capturePrevious(
    target: StoredAnnotationTarget,
    withEvidence: boolean
  ): Promise<AcmgState | null> {
    if (!(await ensureStoredAnnotations(annotations, { ...target, perCaseOnly: true })))
      return refuse(NOT_LOADED)
    const { chr, pos, ref, alt, caseId, variantId } = target
    const row =
      caseId !== null && variantId !== undefined
        ? getPerCaseByVariantId(caseId, variantId, variantKey(target))
        : annotations.getAnnotations(chr, pos, ref, alt)?.global
    const evidenceJson = row?.acmg_evidence ?? null
    if (!withEvidence && hasDecidingAcmgEvidence(evidenceJson)) {
      return refuse(ACMG_EVIDENCE_LOCK_HINT)
    }
    return {
      classification: row?.acmg_classification ?? null,
      ...(withEvidence ? { evidenceJson } : {})
    }
  }

  function offerUndo(
    previous: AcmgState,
    next: AcmgState,
    restore: (prev: AcmgState) => Promise<boolean>
  ): void {
    if (appState === null) return
    const plan = planAcmgUndo(previous, next)
    if (plan === null) return
    if (plan.restore === null) return appState.showSnack(plan.message, 'success')
    appState.showSnack(plan.message, 'success', {
      timeout: UNDO_SNACKBAR_MS,
      action: {
        text: 'Undo',
        callback: () => {
          restore(previous)
            .then((undone) => {
              // A failed undo was rolled back and reported by useAnnotations.
              if (undone) appState.showSnack('ACMG change undone', 'info')
            })
            .catch((e: unknown) => {
              logService.error('ACMG undo failed: ' + formatError(e), 'acmg')
              appState.showSnack('Could not undo the ACMG change', 'error')
            })
        }
      }
    })
  }

  async function setAcmgClassification(
    caseId: number,
    variantId: number,
    ...rest: [...Locus, AcmgClassification | null]
  ): Promise<boolean> {
    const [chr, pos, ref, alt, classification] = rest
    const previous = await capturePrevious({ caseId, variantId, chr, pos, ref, alt }, false)
    if (previous === null) return false
    // Nothing was saved (rolled back and reported): no success message, no Undo.
    if (
      !(await annotations.setAcmgClassification(
        caseId,
        variantId,
        chr,
        pos,
        ref,
        alt,
        classification
      ))
    )
      return false
    offerUndo(previous, { classification }, (prev) =>
      annotations.setAcmgClassification(caseId, variantId, chr, pos, ref, alt, prev.classification)
    )
    return true
  }

  async function setGlobalAcmgClassification(
    ...args: [...Locus, AcmgClassification | null]
  ): Promise<boolean> {
    const [chr, pos, ref, alt, classification] = args
    const previous = await capturePrevious({ caseId: null, chr, pos, ref, alt }, false)
    if (previous === null) return false
    // Nothing was saved (rolled back and reported): no success message, no Undo.
    if (!(await annotations.setGlobalAcmgClassification(chr, pos, ref, alt, classification)))
      return false
    offerUndo(previous, { classification }, (prev) =>
      annotations.setGlobalAcmgClassification(chr, pos, ref, alt, prev.classification)
    )
    return true
  }

  async function setAcmgClassificationWithEvidence(
    caseId: number,
    variantId: number,
    ...rest: [...Locus, AcmgClassification | null, string]
  ): Promise<boolean> {
    const [chr, pos, ref, alt, classification, evidenceJson] = rest
    const previous = await capturePrevious({ caseId, variantId, chr, pos, ref, alt }, true)
    if (previous === null) return false
    const saved = await annotations.setAcmgClassificationWithEvidence(
      caseId,
      variantId,
      chr,
      pos,
      ref,
      alt,
      classification,
      evidenceJson
    )
    if (!saved) return false
    offerUndo(previous, { classification, evidenceJson }, (prev) =>
      annotations.setAcmgClassificationWithEvidence(
        caseId,
        variantId,
        chr,
        pos,
        ref,
        alt,
        prev.classification,
        prev.evidenceJson ?? ''
      )
    )
    return true
  }

  async function setGlobalAcmgClassificationWithEvidence(
    ...args: [...Locus, AcmgClassification | null, string]
  ): Promise<boolean> {
    const [chr, pos, ref, alt, classification, evidenceJson] = args
    const previous = await capturePrevious({ caseId: null, chr, pos, ref, alt }, true)
    if (previous === null) return false
    const saved = await annotations.setGlobalAcmgClassificationWithEvidence(
      chr,
      pos,
      ref,
      alt,
      classification,
      evidenceJson
    )
    if (!saved) return false
    offerUndo(previous, { classification, evidenceJson }, (prev) =>
      annotations.setGlobalAcmgClassificationWithEvidence(
        chr,
        pos,
        ref,
        alt,
        prev.classification,
        prev.evidenceJson ?? ''
      )
    )
    return true
  }

  return {
    setAcmgClassification,
    setGlobalAcmgClassification,
    setAcmgClassificationWithEvidence,
    setGlobalAcmgClassificationWithEvidence
  }
}
