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
 * Every write and undo belongs to the genome build, database and case shown at
 * the click (annotation-write-scope.ts), whatever is open once it is sent.
 * Undo uses the raw setters, so undoing never stacks another undo.
 */
import { inject } from 'vue'
import {
  ACMG_EVIDENCE_LOCK_HINT,
  type AcmgClassification
} from '../../../shared/config/domain.config'
import { useAnnotations, type UseAnnotationsOptions } from './useAnnotations'
import {
  acmgPlan,
  acmgWithEvidencePlan,
  evictAnnotationCacheKeys,
  getPerCaseByVariantId,
  variantKey,
  type AnnotationWriteScope
} from './annotation-cache'
import {
  buildGetter,
  captureAnnotationScope,
  getUserName,
  writeOutsideCache,
  type CapturedScope
} from './annotation-write-scope'
import { useApiService } from './useApiService'
import { ensureStoredAnnotations, type StoredAnnotationTarget } from './useStoredAnnotations'
import { AppStateKey } from './useAppState'
import { hasDecidingAcmgEvidence, planAcmgUndo, type AcmgState } from '../utils/acmg/acmg-undo'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'

const UNDO_SNACKBAR_MS = 8000
const NOT_LOADED =
  'The stored ACMG classification could not be loaded, so it was not changed. Try again.'
const VIEW_CHANGED =
  'The view changed before the ACMG classification could be saved, so nothing was changed.'
const OTHER_DATABASE = 'Not undone: another database is open now.'

/** A case row, or a locus with its global annotation (`caseId: null`). */
type AcmgTarget = StoredAnnotationTarget & { perCaseOnly: true }

type Locus = [chr: string, pos: number, ref: string, alt: string]

export function useAcmgUndo(options: UseAnnotationsOptions = {}) {
  const annotations = useAnnotations(options)
  const build = buildGetter(options)
  const { api } = useApiService()
  const appState = inject(AppStateKey, null)

  /** Tells why nothing was written; `null` reads as "no previous state, do not write". */
  function refuse(message: string): null {
    appState?.showSnack(message, 'error')
    return null
  }

  /**
   * The state a write is about to replace. Null (after telling the user) when
   * it stays unknown, when the view moved on while it was loaded, or when a
   * class without evidence would contradict stored evidence that was not
   * loaded yet when the class was offered.
   */
  async function capturePrevious(
    target: AcmgTarget,
    withEvidence: boolean,
    scope: CapturedScope
  ): Promise<AcmgState | null> {
    const known = await ensureStoredAnnotations(annotations, target, scope.isCurrent)
    if (!scope.isCurrent()) return refuse(VIEW_CHANGED)
    if (!known) return refuse(NOT_LOADED)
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

  /** Write through the cache, for the scope it shows. */
  function write(target: AcmgTarget, state: AcmgState): Promise<boolean> {
    const { chr, pos, ref, alt, caseId, variantId } = target
    const { classification, evidenceJson } = state
    if (caseId !== null && variantId !== undefined) {
      return evidenceJson === undefined
        ? annotations.setAcmgClassification(caseId, variantId, chr, pos, ref, alt, classification)
        : annotations.setAcmgClassificationWithEvidence(
            caseId,
            variantId,
            chr,
            pos,
            ref,
            alt,
            classification,
            evidenceJson
          )
    }
    return evidenceJson === undefined
      ? annotations.setGlobalAcmgClassification(chr, pos, ref, alt, classification)
      : annotations.setGlobalAcmgClassificationWithEvidence(
          chr,
          pos,
          ref,
          alt,
          classification,
          evidenceJson
        )
  }

  /** Undo for a build or case the user has left: its cache must not replace the open one. */
  async function writeElsewhere(
    target: AcmgTarget,
    state: AcmgState,
    captured: CapturedScope
  ): Promise<boolean> {
    if (api === undefined) return false
    const { caseId, variantId } = target
    const scope: AnnotationWriteScope =
      caseId !== null && variantId !== undefined
        ? { kind: 'case', caseId, variantId, build: captured.build }
        : { kind: 'global', build: captured.build }
    const { updates } =
      state.evidenceJson === undefined
        ? acmgPlan(scope, null, state.classification)
        : acmgWithEvidencePlan(scope, state.classification, state.evidenceJson, getUserName())
    await writeOutsideCache(api, scope, target, updates)
    // Back in that scope meanwhile: its rows may have been read before the write.
    if (captured.isShown()) {
      evictAnnotationCacheKeys([variantKey(target)])
      await ensureStoredAnnotations(annotations, target)
    }
    return true
  }

  function offerUndo(
    previous: AcmgState,
    next: AcmgState,
    target: AcmgTarget,
    scope: CapturedScope
  ): void {
    if (appState === null) return
    const plan = planAcmgUndo(previous, next)
    if (plan === null) return
    const undo = async (): Promise<void> => {
      if (!scope.isSameDatabase()) return appState.showSnack(OTHER_DATABASE, 'error')
      const undone = scope.isShown()
        ? await write(target, plan.restore)
        : await writeElsewhere(target, plan.restore, scope)
      // A failed undo was rolled back and reported by useAnnotations.
      if (undone) appState.showSnack('ACMG change undone', 'info')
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

  async function classify(row: Omit<AcmgTarget, 'perCaseOnly'>, next: AcmgState): Promise<boolean> {
    const target: AcmgTarget = { ...row, perCaseOnly: true }
    const scope = captureAnnotationScope(target.caseId, build)
    const previous = await capturePrevious(target, next.evidenceJson !== undefined, scope)
    if (previous === null) return false
    // Nothing was saved (rolled back and reported): no success message, no Undo.
    if (!(await write(target, next))) return false
    offerUndo(previous, next, target, scope)
    return true
  }

  const setAcmgClassification = (
    caseId: number,
    variantId: number,
    ...[chr, pos, ref, alt, classification]: [...Locus, AcmgClassification | null]
  ): Promise<boolean> => classify({ caseId, variantId, chr, pos, ref, alt }, { classification })

  const setGlobalAcmgClassification = (
    ...[chr, pos, ref, alt, classification]: [...Locus, AcmgClassification | null]
  ): Promise<boolean> => classify({ caseId: null, chr, pos, ref, alt }, { classification })

  const setAcmgClassificationWithEvidence = (
    caseId: number,
    variantId: number,
    ...[chr, pos, ref, alt, classification, evidenceJson]: [
      ...Locus,
      AcmgClassification | null,
      string | null
    ]
  ): Promise<boolean> =>
    classify({ caseId, variantId, chr, pos, ref, alt }, { classification, evidenceJson })

  const setGlobalAcmgClassificationWithEvidence = (
    ...[chr, pos, ref, alt, classification, evidenceJson]: [
      ...Locus,
      AcmgClassification | null,
      string | null
    ]
  ): Promise<boolean> =>
    classify({ caseId: null, chr, pos, ref, alt }, { classification, evidenceJson })

  return {
    setAcmgClassification,
    setGlobalAcmgClassification,
    setAcmgClassificationWithEvidence,
    setGlobalAcmgClassificationWithEvidence
  }
}
