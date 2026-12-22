/**
 * Sets ACMG classes, with an undo snackbar.
 *
 * Each setter reads what is stored, writes, then shows "Classified as …" with
 * an Undo that restores exactly that class (and evidence, when the change
 * carried evidence). Nothing is written when it cannot be read ("not loaded" is
 * not "not classified"), or when it was changed since it was shown (or, for
 * Undo, since the change being undone): the user then sees the stored class.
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
  confirmedAnnotation,
  databaseSession,
  globalRow,
  readAnnotation,
  type AnnotationRow,
  type AnnotationRowRef
} from './annotation-cache'
import { NotSentError } from './annotation-messages'
import { buildGetter, getUserName } from './annotation-scope'
import { readStoredAgain } from './useStoredAnnotation'
import { useApiService } from './useApiService'
import { OtherDatabaseError } from './annotation-writes'
import { AppStateKey } from './useAppState'
import {
  evidenceFingerprint,
  hasDecidingAcmgEvidence,
  planAcmgUndo,
  type AcmgState
} from '../utils/acmg/acmg-undo'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'

const UNDO_SNACKBAR_MS = 8000
const NOT_LOADED =
  'The stored ACMG classification could not be loaded, so it was not changed. Try again.'

/** Another user got there first, or a later change of one's own. */
const changedMeanwhile = (stored: AcmgClassification | null, whatNow: string): string =>
  `This variant was changed meanwhile: it is now stored ${stored === null ? 'without an ACMG class' : `as ${stored}`}. ${whatNow}`
const CHOOSE_AGAIN = 'Your choice was not saved; choose again to replace it.'
const NOT_UNDONE = 'Nothing was undone.'

const stateOf = (row: AnnotationRow | null): AcmgState => ({
  classification: row?.acmg_classification ?? null,
  evidenceJson: row?.acmg_evidence ?? null
})

/** The stored state is this one; evidence counts where the change touched it. */
const isStoredAs = (stored: AcmgState, { classification, evidenceJson }: AcmgState): boolean =>
  stored.classification === classification &&
  (evidenceJson === undefined ||
    evidenceFingerprint(stored.evidenceJson) === evidenceFingerprint(evidenceJson))

type Locus = [chr: string, pos: number, ref: string, alt: string]

export function useAcmgUndo(options: UseAnnotationsOptions = {}) {
  const { api } = useApiService()
  const save = useAnnotationSaver()
  const build = buildGetter(options)
  const appState = inject(AppStateKey, null)

  /**
   * Resolves to the class and evidence that were stored before, or null when
   * nothing was saved. Refuses to replace a state other than `undone`, or
   * without it, other than what the row shows now: with and without the
   * changes that are still unanswered.
   */
  async function write(
    row: AnnotationRowRef | null,
    state: AcmgState,
    undone?: AcmgState
  ): Promise<AcmgState | null> {
    const { classification, evidenceJson } = state
    const withEvidence = evidenceJson !== undefined
    const shown = row === null ? [] : [readAnnotation(row), confirmedAnnotation(row)]
    const wasShown = shown.every((s) => s !== undefined)
    const seen = undone === undefined ? shown.map((s) => stateOf(s ?? null)) : [undone]
    let previous: AcmgState = { classification: null }
    const beforeSend = async (): Promise<void> => {
      if (row === null || api === undefined) return
      const stored = stateOf(await readStoredAgain(api, row, NOT_LOADED))
      if ((undone !== undefined || wasShown) && !seen.some((s) => isStoredAs(stored, s))) {
        const whatNow = undone === undefined ? CHOOSE_AGAIN : NOT_UNDONE
        throw new NotSentError(changedMeanwhile(stored.classification, whatNow))
      }
      // A class without evidence would contradict it.
      if (!withEvidence && hasDecidingAcmgEvidence(stored.evidenceJson)) {
        throw new NotSentError(ACMG_EVIDENCE_LOCK_HINT)
      }
      previous = {
        classification: stored.classification,
        ...(withEvidence ? { evidenceJson: stored.evidenceJson } : {})
      }
    }
    const isSaved = await save(
      row,
      {
        acmg_classification: classification,
        ...(withEvidence ? { acmg_evidence: evidenceJson, user_name: getUserName() } : {})
      },
      'ACMG classification',
      { beforeSend }
    )
    return isSaved ? previous : null
  }

  function offerUndo(row: AnnotationRowRef, previous: AcmgState, next: AcmgState): void {
    if (appState === null) return
    const plan = planAcmgUndo(previous, next)
    if (plan === null) return
    const session = databaseSession()
    const undo = async (): Promise<void> => {
      if (databaseSession() !== session) {
        return appState.showSnack(new OtherDatabaseError().message, 'error')
      }
      // A failed undo was taken back and reported.
      if ((await write(row, plan.restore, next)) !== null)
        appState.showSnack('ACMG change undone', 'info')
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
    const previous = await write(row, next)
    // Nothing was saved (taken back and reported): no success message, no Undo.
    if (row === null || previous === null) return false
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
