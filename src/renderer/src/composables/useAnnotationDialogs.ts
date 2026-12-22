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
  annotationCache,
  getPerCaseByVariantId,
  hasPerCaseByVariantId,
  variantKey
} from './annotation-cache'
import type {
  CaseVariantAnnotation,
  VariantAnnotation
} from '../../../shared/types/database-entities'

type DialogVariant = Variant | AnnotationTarget

type StoredRow = Pick<VariantAnnotation, 'created_at' | 'updated_at'> &
  Partial<Pick<VariantAnnotation, 'acmg_classification'>>

/** The annotation composable return type (subset used here) */
interface AnnotationFunctions {
  getAcmgEvidence: (chr: string, pos: number, ref: string, alt: string) => string | null
  toggleStar: (
    caseId: number,
    variantId: number,
    chr: string,
    pos: number,
    ref: string,
    alt: string
  ) => Promise<boolean>
  setAcmgClassification: (
    caseId: number,
    variantId: number,
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    classification: AcmgClassification | null
  ) => Promise<boolean>
  setAcmgClassificationWithEvidence: (
    caseId: number,
    variantId: number,
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    classification: AcmgClassification | null,
    evidenceJson: string
  ) => Promise<boolean>
  upsertGlobalComment: (
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    comment: string | null
  ) => Promise<boolean>
  upsertPerCaseComment: (
    caseId: number,
    variantId: number,
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    comment: string | null
  ) => Promise<boolean>
  getAnnotations: (
    chr: string,
    pos: number,
    ref: string,
    alt: string
  ) =>
    | {
        global: StoredRow | null
        perCase: StoredRow | null
      }
    | undefined
  // Global variants (used when scope === 'all' or in cohort mode)
  toggleGlobalStar?: (chr: string, pos: number, ref: string, alt: string) => Promise<boolean>
  setGlobalAcmgClassification?: (
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    classification: AcmgClassification | null
  ) => Promise<boolean>
  setGlobalAcmgClassificationWithEvidence?: (
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    classification: AcmgClassification | null,
    evidenceJson: string
  ) => Promise<boolean>
  getGlobalAcmgEvidence?: (chr: string, pos: number, ref: string, alt: string) => string | null
  getGlobalComment?: (chr: string, pos: number, ref: string, alt: string) => string | null
  getPerCaseComment?: (chr: string, pos: number, ref: string, alt: string) => string | null
}

export function useAnnotationDialogs(
  caseId: Ref<number | null>,
  annotations: AnnotationFunctions,
  scope?: Ref<AnnotationScope>
) {
  // Comment dialog state
  const commentDialogOpen = ref(false)
  const selectedVariantForComment = ref<DialogVariant | null>(null)

  // ACMG evidence dialog state
  const acmgEvidenceDialogRef = ref<InstanceType<typeof AcmgEvidenceDialog> | null>(null)
  const selectedVariantForAcmg = ref<DialogVariant | null>(null)

  const resolveCaseId = (v: DialogVariant | null): number | null =>
    v && 'case_id' in v && typeof v.case_id === 'number' ? v.case_id : caseId.value

  const perCaseOf = (v: DialogVariant): CaseVariantAnnotation | null | undefined => {
    const cid = resolveCaseId(v)
    if (typeof cid !== 'number' || typeof v.id !== 'number') return undefined
    const coordKey = variantKey(v)
    if (hasPerCaseByVariantId(cid, v.id) || annotationCache.value.has(coordKey)) {
      return getPerCaseByVariantId(cid, v.id, coordKey) ?? null
    }
    return undefined
  }

  /** Evidence JSON of the slot the current scope reads and writes. */
  const evidenceFor = (v: DialogVariant): string | null => {
    if ((scope?.value ?? 'case') === 'all') {
      return annotations.getGlobalAcmgEvidence
        ? annotations.getGlobalAcmgEvidence(v.chr, v.pos, v.ref, v.alt)
        : annotations.getAcmgEvidence(v.chr, v.pos, v.ref, v.alt)
    }
    const pc = perCaseOf(v)
    return pc !== undefined
      ? (pc?.acmg_evidence ?? null)
      : annotations.getAcmgEvidence(v.chr, v.pos, v.ref, v.alt)
  }

  const acmgEvidenceJson = computed(() => {
    const v = selectedVariantForAcmg.value
    return v === null ? null : evidenceFor(v)
  })

  /** The class stored with that evidence. */
  const acmgStoredClassification = computed(() => {
    const v = selectedVariantForAcmg.value
    if (v === null) return null
    const pc = (scope?.value ?? 'case') === 'case' ? perCaseOf(v) : undefined
    const cached = annotations.getAnnotations(v.chr, v.pos, v.ref, v.alt)
    const row = pc !== undefined ? pc : scope?.value === 'all' ? cached?.global : cached?.perCase
    return row?.acmg_classification ?? null
  })

  /** Stored evidence decides the class: a quick class would contradict it. */
  const hasAcmgEvidence = (v: DialogVariant): boolean => hasDecidingAcmgEvidence(evidenceFor(v))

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
    const effectiveScope = scope?.value ?? 'case'
    if (effectiveScope === 'all' && annotations.toggleGlobalStar) {
      await annotations.toggleGlobalStar(item.chr, item.pos, item.ref, item.alt)
    } else if (caseId.value !== null && item.id !== undefined) {
      await annotations.toggleStar(caseId.value, item.id, item.chr, item.pos, item.ref, item.alt)
    }
  }

  /** Quick ACMG classification (no evidence, just set the classification) */
  const handleQuickAcmgSelect = async (
    item: DialogVariant,
    classification: AcmgClassification | null
  ): Promise<void> => {
    const effectiveScope = scope?.value ?? 'case'
    if (effectiveScope === 'all' && annotations.setGlobalAcmgClassification) {
      await annotations.setGlobalAcmgClassification(
        item.chr,
        item.pos,
        item.ref,
        item.alt,
        classification
      )
    } else if (caseId.value !== null && item.id !== undefined) {
      await annotations.setAcmgClassification(
        caseId.value,
        item.id,
        item.chr,
        item.pos,
        item.ref,
        item.alt,
        classification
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
    const effectiveScope = scope?.value ?? 'case'
    if (effectiveScope === 'all' && annotations.setGlobalAcmgClassificationWithEvidence) {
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

  /** The selected variant's comment can be stored for one case (else: global only). */
  const canCommentPerCase = computed(
    () =>
      (scope?.value ?? 'case') === 'case' &&
      caseId.value !== null &&
      selectedVariantForComment.value?.id !== undefined
  )

  /** Handle comment save */
  const handleCommentSave = async (data: {
    globalComment: string | null
    perCaseComment: string | null
    globalChanged: boolean
    perCaseChanged: boolean
  }): Promise<void> => {
    if (!selectedVariantForComment.value) return
    const v = selectedVariantForComment.value
    const { chr, pos, ref: r, alt } = v
    const opening = commentOpening

    // Both are sent now: after an answer another case or database may be open.
    const saves: Array<Promise<boolean>> = []
    if (data.globalChanged) {
      saves.push(annotations.upsertGlobalComment(chr, pos, r, alt, data.globalComment))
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
              data.perCaseComment
            )
          : Promise.resolve(false)
      )
    }

    // A failed save keeps the dialog open, so the typed comment is not lost (#486).
    if ((await Promise.all(saves)).includes(false) || opening !== commentOpening) return
    commentDialogOpen.value = false
  }

  /** Get per-case comment for a variant, returning null if mismatched case variant */
  const getPerCaseCommentFor = (v: DialogVariant | null): string | null => {
    if (!v) return null
    const pc = perCaseOf(v)
    return pc !== undefined
      ? (pc?.per_case_comment ?? null)
      : (annotations.getPerCaseComment?.(v.chr, v.pos, v.ref, v.alt) ?? null)
  }

  /** Get global timestamps from annotation cache */
  const getGlobalTimestamps = (
    item: DialogVariant | null
  ): { created_at: number; updated_at: number } | null => {
    if (!item) return null
    const g = annotations.getAnnotations(item.chr, item.pos, item.ref, item.alt)?.global
    return g ? { created_at: g.created_at, updated_at: g.updated_at } : null
  }

  /** Get per-case timestamps from annotation cache */
  const getPerCaseTimestamps = (
    item: DialogVariant | null
  ): { created_at: number; updated_at: number } | null => {
    if (!item) return null
    const pc = perCaseOf(item)
    const src =
      pc !== undefined
        ? pc
        : (annotations.getAnnotations(item.chr, item.pos, item.ref, item.alt)?.perCase ?? null)
    return src ? { created_at: src.created_at, updated_at: src.updated_at } : null
  }

  return {
    commentDialogOpen,
    selectedVariantForComment,
    selectedVariantForAcmg,
    acmgEvidenceDialogRef,
    acmgEvidenceJson,
    acmgStoredClassification,
    acmgVariantData,
    acmgVariantLabel,
    openCommentDialog,
    openAcmgEvidenceDialog,
    handleStarToggle,
    handleQuickAcmgSelect,
    hasAcmgEvidence,
    canCommentPerCase,
    handleAcmgEvidenceChange,
    handleCommentSave,
    getPerCaseCommentFor,
    getGlobalTimestamps,
    getPerCaseTimestamps
  }
}
