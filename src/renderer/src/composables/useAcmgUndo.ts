/**
 * ACMG classification setters with an undo snackbar.
 *
 * Drop-in replacements for the four `useAnnotations` ACMG setters (same
 * signatures; a failed write resolves `false` and offers nothing). Each
 * captures the previous state (loading it when it is not cached), performs the
 * write, then shows "Classified as …" with an Undo action that restores the
 * exact previous classification (and evidence, when the change carried
 * evidence). A previous state that stays unknown gets the message without
 * Undo: "not loaded" is not "not classified", and restoring it would erase the
 * stored class.
 * Undo uses the raw setters, so undoing never stacks another undo.
 */
import { inject } from 'vue'
import type { AcmgClassification } from '../../../shared/config/domain.config'
import { useAnnotations, type UseAnnotationsOptions } from './useAnnotations'
import {
  getPerCaseByVariantId,
  hasLoadedPerCaseByVariantId,
  hasPerCaseByVariantId,
  unloadedSlotOf,
  variantKey
} from './annotation-cache'
import type { CaseVariantAnnotation } from '../../../shared/types/database-entities'
import { AppStateKey } from './useAppState'
import { planAcmgUndo, type AcmgState } from '../utils/acmg/acmg-undo'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'

const UNDO_SNACKBAR_MS = 8000

type Locus = [chr: string, pos: number, ref: string, alt: string]

export function useAcmgUndo(options: UseAnnotationsOptions = {}) {
  const annotations = useAnnotations(options)
  const appState = inject(AppStateKey, null)

  async function capturePerCasePrevious(
    caseId: number,
    variantId: number,
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    withEvidence: boolean
  ): Promise<AcmgState | null> {
    const key = variantKey({ chr, pos, ref, alt })
    // A pending write on a row that was never loaded caches only its own fields.
    const known = (): CaseVariantAnnotation | null | undefined =>
      hasPerCaseByVariantId(caseId, variantId) && !hasLoadedPerCaseByVariantId(caseId, variantId)
        ? undefined
        : getPerCaseByVariantId(caseId, variantId, key)
    let rowPc = known()
    if (rowPc === undefined) {
      await annotations.loadAnnotations(caseId, chr, pos, ref, alt, variantId)
      rowPc = known()
    }
    if (rowPc === undefined) return null
    return {
      classification: rowPc?.acmg_classification ?? null,
      ...(withEvidence ? { evidenceJson: rowPc?.acmg_evidence ?? null } : {})
    }
  }

  async function captureGlobalPrevious(
    locus: Locus,
    withEvidence: boolean
  ): Promise<AcmgState | null> {
    const [chr, pos, ref, alt] = locus
    const known = (): boolean =>
      annotations.getAnnotations(...locus) !== undefined &&
      unloadedSlotOf(variantKey({ chr, pos, ref, alt })) !== 'global'
    if (!known()) {
      await annotations.loadGlobalAnnotations(...locus)
      if (!known()) return null
    }
    return {
      classification: annotations.getGlobalAcmgClassification(...locus),
      ...(withEvidence ? { evidenceJson: annotations.getGlobalAcmgEvidence(...locus) } : {})
    }
  }

  function offerUndo(
    previous: AcmgState | null,
    next: AcmgState,
    restore: (prev: AcmgState) => Promise<boolean>
  ): void {
    if (appState === null) return
    if (previous === null) {
      const msg =
        next.classification === null
          ? 'ACMG classification cleared'
          : `Classified as ${next.classification}`
      return appState.showSnack(msg, 'success')
    }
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
    const previous = await capturePerCasePrevious(caseId, variantId, chr, pos, ref, alt, false)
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
    const previous = await captureGlobalPrevious([chr, pos, ref, alt], false)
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
    const previous = await capturePerCasePrevious(caseId, variantId, chr, pos, ref, alt, true)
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
    const previous = await captureGlobalPrevious([chr, pos, ref, alt], true)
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
