/**
 * Sets ACMG classes, with an undo snackbar.
 *
 * Each setter reads what is stored, writes, then shows "Classified as …" with
 * an Undo that restores exactly that class (and evidence, when the change
 * carried evidence). Nothing is written when it cannot be read ("not loaded" is
 * not "not classified"), or when another user changed it since it was shown:
 * the user then sees the stored class and decides again.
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
  mustBeRead,
  readAnnotation,
  type AnnotationRow,
  type AnnotationRowRef
} from './annotation-cache'
import { rereadAnnotations } from './annotation-loads'
import { NotSentError } from './annotation-messages'
import { buildGetter, getUserName } from './annotation-scope'
import { useApiService } from './useApiService'
import { OtherDatabaseError } from './annotation-writes'
import { AppStateKey } from './useAppState'
import { hasDecidingAcmgEvidence, planAcmgUndo, type AcmgState } from '../utils/acmg/acmg-undo'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'

const UNDO_SNACKBAR_MS = 8000
const NOT_LOADED =
  'The stored ACMG classification could not be loaded, so it was not changed. Try again.'

/** Another user got there first. */
const changedMeanwhile = (stored: AcmgClassification | null): string =>
  `This variant was changed meanwhile: it is now stored ${stored === null ? 'without an ACMG class' : `as ${stored}`}. Your choice was not saved; choose again to replace it.`

const isSameAcmg = (a: AnnotationRow | null, b: AnnotationRow | null): boolean =>
  (a?.acmg_classification ?? null) === (b?.acmg_classification ?? null) &&
  (a?.acmg_evidence ?? null) === (b?.acmg_evidence ?? null)

type Locus = [chr: string, pos: number, ref: string, alt: string]

export function useAcmgUndo(options: UseAnnotationsOptions = {}) {
  const { api } = useApiService()
  const save = useAnnotationSaver()
  const build = buildGetter(options)
  const appState = inject(AppStateKey, null)

  /**
   * Reads the state a write is about to replace, in the write's turn. `seen`
   * is what the row showed when the user decided: with and without the changes
   * that were still unanswered then.
   */
  async function readPrevious(
    row: AnnotationRowRef,
    seen: Array<AnnotationRow | null | undefined>
  ): Promise<AnnotationRow | null> {
    if (api === undefined) throw new NotSentError(NOT_LOADED)
    const session = databaseSession()
    // A second read, should an event have outdated the first.
    for (let reads = 0; reads === 0 || (reads < 2 && mustBeRead(row)); reads++) {
      const isRead = await rereadAnnotations(api, [row])
      if (databaseSession() !== session) throw new OtherDatabaseError()
      if (!isRead) throw new NotSentError(NOT_LOADED)
    }
    const stored = confirmedAnnotation(row)
    if (stored === undefined) throw new NotSentError(NOT_LOADED)
    const wasShown = seen.every((s) => s !== undefined)
    if (wasShown && !seen.some((s) => isSameAcmg(s ?? null, stored))) {
      throw new NotSentError(changedMeanwhile(stored?.acmg_classification ?? null))
    }
    return stored
  }

  /** Resolves to the class and evidence that were stored before, or null when nothing was saved. */
  async function write(row: AnnotationRowRef | null, state: AcmgState): Promise<AcmgState | null> {
    const { classification, evidenceJson } = state
    const withEvidence = evidenceJson !== undefined
    const seen = row === null ? [] : [readAnnotation(row), confirmedAnnotation(row)]
    let previous: AcmgState = { classification: null }
    const beforeSend = async (): Promise<void> => {
      if (row === null) return
      const stored = await readPrevious(row, seen)
      const storedEvidence = stored?.acmg_evidence ?? null
      // A class without evidence would contradict it.
      if (!withEvidence && hasDecidingAcmgEvidence(storedEvidence)) {
        throw new NotSentError(ACMG_EVIDENCE_LOCK_HINT)
      }
      previous = {
        classification: stored?.acmg_classification ?? null,
        ...(withEvidence ? { evidenceJson: storedEvidence } : {})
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
      if ((await write(row, plan.restore)) !== null)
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
