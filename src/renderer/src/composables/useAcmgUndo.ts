/**
 * Sets ACMG classes, with an undo snackbar.
 *
 * Each setter writes, then shows "Classified as …" with an Undo that restores
 * exactly the class that was stored before (and evidence, when the change
 * carried evidence). Nothing is written when that class cannot be read ("not
 * loaded" is not "not classified"), or when another one is stored than the row
 * showed (not loaded yet, or changed meanwhile, which the database checks in
 * the step that writes) or, for Undo, than the change being undone left: the
 * user then sees the stored class. Stars have no such check:
 * the user sets them on or off, and that is what is stored either way.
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
import type { ExpectedValues } from '../../../shared/types/expected-values'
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
import { storedForWrite } from './useStoredAnnotation'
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
const notShownYet = (stored: AcmgClassification | null, whatNow: string): string =>
  `This variant already has ${stored === null ? 'ACMG evidence' : `the class ${stored}`}, which was not shown yet. ${whatNow}`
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
   * changes that are still unanswered. A row that is not loaded shows no class.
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
    const nothing: AcmgState = { classification: null, ...(withEvidence && { evidenceJson: null }) }
    const seen =
      undone === undefined ? shown.map((s) => (s === undefined ? nothing : stateOf(s))) : [undone]
    let previous: AcmgState = { classification: null }
    const beforeSend = async (): Promise<ExpectedValues> => {
      if (row === null || api === undefined) return {}
      const stored = stateOf(await storedForWrite(api, row, NOT_LOADED))
      const isSeen = seen.some((s) => isStoredAs(stored, s))
      if (undone !== undefined && !isSeen) {
        throw new NotSentError(changedMeanwhile(stored.classification, NOT_UNDONE))
      }
      // A class without evidence would contradict it.
      if (!withEvidence && hasDecidingAcmgEvidence(stored.evidenceJson)) {
        throw new NotSentError(ACMG_EVIDENCE_LOCK_HINT)
      }
      // Storing what is stored already replaces nothing.
      if (!isSeen && !isStoredAs(stored, state)) {
        const tell = wasShown ? changedMeanwhile : notShownYet
        throw new NotSentError(tell(stored.classification, CHOOSE_AGAIN))
      }
      previous = {
        classification: stored.classification,
        ...(withEvidence ? { evidenceJson: stored.evidenceJson } : {})
      }
      // The evidence always: a class alone must not contradict it.
      return {
        acmg_classification: [stored.classification],
        acmg_evidence: [stored.evidenceJson]
      }
    }
    const onConflict = (now: AnnotationRow): string => {
      const stored = stateOf(now)
      if (undone !== undefined) return changedMeanwhile(stored.classification, NOT_UNDONE)
      return !withEvidence && hasDecidingAcmgEvidence(stored.evidenceJson)
        ? ACMG_EVIDENCE_LOCK_HINT
        : changedMeanwhile(stored.classification, CHOOSE_AGAIN)
    }
    const isSaved = await save(
      row,
      {
        acmg_classification: classification,
        ...(withEvidence ? { acmg_evidence: evidenceJson, user_name: getUserName() } : {})
      },
      'ACMG classification',
      { beforeSend, onConflict }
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
