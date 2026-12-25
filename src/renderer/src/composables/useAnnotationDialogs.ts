/**
 * Composable for annotation dialog state management
 *
 * Manages the state and handlers for comment and ACMG evidence dialogs
 * in the variant table. Extracted from VariantTable.vue.
 */

import { ref, computed, nextTick, type Ref } from 'vue'
import type { Variant } from '../../../shared/types/api'
import type { AcmgClassification } from '../../../shared/config/domain.config'
import type AcmgEvidenceDialog from '../components/AcmgEvidenceDialog.vue'
import type { AnnotationScope, AnnotationTarget } from '../../../shared/types/annotations'
import { hasDecidingAcmgEvidence } from '../utils/acmg/acmg-undo'
import {
  annotationTimestamps,
  caseRow,
  globalRow,
  readAnnotation,
  type AnnotationRowRef,
  type ShownAnnotation
} from './annotation-cache'
import type { useAnnotations } from './useAnnotations'
import type { useAcmgUndo } from './useAcmgUndo'
import type { SeenComments } from './useCommentDraft'
import { useStoredAnnotation, type StoredAnnotationState } from './useStoredAnnotation'

type DialogVariant = Variant | AnnotationTarget

/** The saves the dialogs and the row menu call; ACMG classes with their Undo. */
export type AnnotationActions = Pick<
  ReturnType<typeof useAnnotations>,
  'toggleStar' | 'toggleGlobalStar' | 'upsertGlobalComment' | 'upsertPerCaseComment'
> &
  ReturnType<typeof useAcmgUndo>

export function useAnnotationDialogs(
  caseId: Ref<number | null>,
  annotations: AnnotationActions,
  scope: Ref<AnnotationScope>,
  /** Genome build of the rows shown; global annotations belong to one build (#577). */
  build: () => string | null
) {
  // Comment dialog state
  const commentDialogOpen = ref(false)
  const selectedVariantForComment = ref<DialogVariant | null>(null)

  // ACMG evidence dialog state
  const acmgEvidenceDialogRef = ref<InstanceType<typeof AcmgEvidenceDialog> | null>(null)
  const selectedVariantForAcmg = ref<DialogVariant | null>(null)

  const globalRowOf = (v: DialogVariant | null): AnnotationRowRef | null =>
    v === null ? null : globalRow(build(), v)

  /** The variant's row in this case; null in the "All" scope and the cohort view. */
  const caseRowOf = (v: DialogVariant | null): AnnotationRowRef | null =>
    v === null || scope.value !== 'case' || caseId.value === null || v.id === undefined
      ? null
      : caseRow(caseId.value, v.id, v)

  /** The row the current scope reads and writes. */
  const scopedRowOf = (v: DialogVariant | null): AnnotationRowRef | null =>
    scope.value === 'case' ? caseRowOf(v) : globalRowOf(v)

  // A dialog edits what is stored, so it stays closed to input until that is loaded.
  const isCommenting = (): boolean => commentDialogOpen.value
  const globalNote = useStoredAnnotation(
    () => globalRowOf(selectedVariantForComment.value),
    isCommenting
  )
  const caseNote = useStoredAnnotation(
    () => caseRowOf(selectedVariantForComment.value),
    isCommenting
  )
  const evidence = useStoredAnnotation(
    () => scopedRowOf(selectedVariantForAcmg.value),
    () => acmgEvidenceDialogRef.value?.isOpen === true
  )

  /** The selected variant's comment can be stored for one case (else: global only). */
  const canCommentPerCase = computed(() => caseRowOf(selectedVariantForComment.value) !== null)

  const comments = computed(() => ({
    global: globalNote.stored.value?.global_comment ?? null,
    globalTimestamps: annotationTimestamps(globalNote.stored.value),
    perCase: caseNote.stored.value?.per_case_comment ?? null,
    perCaseTimestamps: annotationTimestamps(caseNote.stored.value)
  }))
  const commentState = computed<StoredAnnotationState>(() => {
    const states = [globalNote, ...(canCommentPerCase.value ? [caseNote] : [])].map(
      ({ state }) => state.value
    )
    return states.find((s) => s === 'failed') ?? states.find((s) => s === 'loading') ?? 'ready'
  })
  const retryComments = async (): Promise<void> =>
    void (await Promise.all([globalNote.retry(), caseNote.retry()]))

  /** Stored evidence decides the class: a quick class would contradict it. */
  const hasAcmgEvidence = (v: DialogVariant): boolean => {
    const row = scopedRowOf(v)
    return row !== null && hasDecidingAcmgEvidence(readAnnotation(row)?.acmg_evidence)
  }

  const acmgVariantData = computed(() => {
    const v = selectedVariantForAcmg.value
    if (v === null) return null
    return {
      gnomad_af: v.gnomad_af ?? null,
      cadd: v.cadd ?? ('cadd_phred' in v ? v.cadd_phred : null) ?? null,
      clinvar: v.clinvar ?? null
    }
  })

  const acmgVariantLabel = computed(() => {
    const v = selectedVariantForAcmg.value
    if (v === null) return ''
    return `${v.chr}:${v.pos} ${v.ref}>${v.alt}${v.gene_symbol != null ? ` (${v.gene_symbol})` : ''}`
  })

  /** Counts openings: a save must not close the dialog of a later one. */
  let commentOpening = 0

  /** Open comment dialog for a variant */
  const openCommentDialog = (item: DialogVariant) => {
    commentOpening++
    selectedVariantForComment.value = item
    commentDialogOpen.value = true
  }

  /** Open ACMG evidence dialog for a variant */
  const openAcmgEvidenceDialog = (item: DialogVariant): void => {
    selectedVariantForAcmg.value = item
    nextTick(() => {
      acmgEvidenceDialogRef.value?.open()
    })
  }

  /** Handle star toggle (per-case or global depending on scope) */
  const handleStarToggle = async (item: DialogVariant): Promise<void> => {
    if (scope.value === 'all') {
      await annotations.toggleGlobalStar(item.chr, item.pos, item.ref, item.alt)
    } else if (caseId.value !== null && item.id !== undefined) {
      await annotations.toggleStar(caseId.value, item.id, item.chr, item.pos, item.ref, item.alt)
    }
  }

  /** Quick ACMG classification (no evidence, just set the classification) */
  const handleQuickAcmgSelect = async (
    item: DialogVariant,
    classification: AcmgClassification | null,
    /** What the row showed when the menu opened. */
    shown?: ShownAnnotation
  ): Promise<void> => {
    if (scope.value === 'all') {
      await annotations.setGlobalAcmgClassification(
        item.chr,
        item.pos,
        item.ref,
        item.alt,
        classification,
        shown
      )
    } else if (caseId.value !== null && item.id !== undefined) {
      await annotations.setAcmgClassification(
        caseId.value,
        item.id,
        item.chr,
        item.pos,
        item.ref,
        item.alt,
        classification,
        shown
      )
    }
  }

  /** Handle ACMG evidence change from dialog; resolves false when nothing was saved */
  const handleAcmgEvidenceChange = async (payload: {
    classification: AcmgClassification | null
    evidenceJson: string
  }): Promise<boolean> => {
    const v = selectedVariantForAcmg.value
    if (v === null) return false
    if (scope.value === 'all') {
      return annotations.setGlobalAcmgClassificationWithEvidence(
        v.chr,
        v.pos,
        v.ref,
        v.alt,
        payload.classification,
        payload.evidenceJson
      )
    } else if (caseId.value !== null && v.id !== undefined) {
      return annotations.setAcmgClassificationWithEvidence(
        caseId.value,
        v.id,
        v.chr,
        v.pos,
        v.ref,
        v.alt,
        payload.classification,
        payload.evidenceJson
      )
    }
    return false
  }

  /** Handle comment save */
  const handleCommentSave = async (data: {
    globalComment: string | null
    perCaseComment: string | null
    globalChanged: boolean
    perCaseChanged: boolean
    globalSeen: SeenComments
    perCaseSeen: SeenComments
    isTypedOn?: () => boolean
  }): Promise<void> => {
    if (!selectedVariantForComment.value) return
    const v = selectedVariantForComment.value
    const { chr, pos, ref: r, alt } = v
    const opening = commentOpening

    // Both are sent now: after an answer another case or database may be open.
    const saves: Array<Promise<boolean>> = []
    if (data.globalChanged) {
      saves.push(
        annotations.upsertGlobalComment(chr, pos, r, alt, data.globalComment, data.globalSeen)
      )
    }
    if (data.perCaseChanged) {
      saves.push(
        // Never close as if saved: without a case there is nowhere to store it.
        canCommentPerCase.value && caseId.value !== null && v.id !== undefined
          ? annotations.upsertPerCaseComment(
              caseId.value,
              v.id,
              chr,
              pos,
              r,
              alt,
              data.perCaseComment,
              data.perCaseSeen
            )
          : Promise.resolve(false)
      )
    }

    // A failed save keeps the dialog open, so the typed comment is not lost (#486).
    if ((await Promise.all(saves)).includes(false) || opening !== commentOpening) return
    if (data.isTypedOn?.() !== true) commentDialogOpen.value = false
  }

  return {
    commentDialogOpen,
    selectedVariantForAcmg,
    acmgEvidenceDialogRef,
    comments,
    commentState,
    retryComments,
    evidence,
    acmgVariantData,
    acmgVariantLabel,
    openCommentDialog,
    openAcmgEvidenceDialog,
    handleStarToggle,
    handleQuickAcmgSelect,
    hasAcmgEvidence,
    canCommentPerCase,
    handleAcmgEvidenceChange,
    handleCommentSave
  }
}
