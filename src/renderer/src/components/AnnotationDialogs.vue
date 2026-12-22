<template>
  <v-snackbar v-model="snackbar.visible" :color="snackbar.color" :timeout="3000" location="bottom">
    {{ snackbar.message }}
  </v-snackbar>

  <CommentDialog
    v-model="commentDialogOpen"
    :global-comment="storedGlobalComment"
    :per-case-comment="storedPerCaseComment"
    :stored-state="commentState"
    :global-timestamps="getGlobalTimestamps(selectedVariantForComment)"
    :per-case-timestamps="
      canCommentPerCase ? getPerCaseTimestamps(selectedVariantForComment) : null
    "
    :per-case-editable="canCommentPerCase"
    @save="handleCommentSave"
    @retry="retryComments"
  />

  <AcmgEvidenceDialog
    ref="acmgEvidenceDialogRef"
    :evidence-json="storedEvidenceJson"
    :stored-classification="storedClassification"
    :stored-state="evidenceState"
    :variant-data="acmgVariantData"
    :variant-label="acmgVariantLabel"
    :variant-cdna="selectedVariantForAcmg?.cdna ?? null"
    :variant-aa-change="selectedVariantForAcmg?.aa_change ?? null"
    :save="handleAcmgEvidenceChange"
    @retry="retryEvidence"
  />
</template>

<script setup lang="ts">
import { toRef, computed } from 'vue'
import CommentDialog from './CommentDialog.vue'
import AcmgEvidenceDialog from './AcmgEvidenceDialog.vue'
import { useAnnotationDialogs } from '../composables/useAnnotationDialogs'
import { useVariantLinks } from '../composables/useVariantLinks'
import { storedTargetOf, useStoredAnnotations } from '../composables/useStoredAnnotations'
import type { useAnnotations } from '../composables/useAnnotations'
import type { AnnotationScope } from '../../../shared/types/annotations'

interface Props {
  caseId: number | null
  annotationScope?: AnnotationScope
  annotationActions: {
    getAcmgEvidence: ReturnType<typeof useAnnotations>['getAcmgEvidence']
    toggleStar: ReturnType<typeof useAnnotations>['toggleStar']
    setAcmgClassification: ReturnType<typeof useAnnotations>['setAcmgClassification']
    setAcmgClassificationWithEvidence: ReturnType<
      typeof useAnnotations
    >['setAcmgClassificationWithEvidence']
    upsertGlobalComment: ReturnType<typeof useAnnotations>['upsertGlobalComment']
    upsertPerCaseComment: ReturnType<typeof useAnnotations>['upsertPerCaseComment']
    getAnnotations: ReturnType<typeof useAnnotations>['getAnnotations']
    getGlobalComment: ReturnType<typeof useAnnotations>['getGlobalComment']
    getPerCaseComment: ReturnType<typeof useAnnotations>['getPerCaseComment']
    // Global methods (used when scope === 'all')
    toggleGlobalStar?: ReturnType<typeof useAnnotations>['toggleGlobalStar']
    setGlobalAcmgClassification?: ReturnType<typeof useAnnotations>['setGlobalAcmgClassification']
    setGlobalAcmgClassificationWithEvidence?: ReturnType<
      typeof useAnnotations
    >['setGlobalAcmgClassificationWithEvidence']
    getGlobalAcmgEvidence?: ReturnType<typeof useAnnotations>['getGlobalAcmgEvidence']
  }
}

const props = withDefaults(defineProps<Props>(), {
  annotationScope: 'case'
})

const emit = defineEmits<{
  changed: []
}>()

const effectiveScope = computed(() => props.annotationScope)

const { snackbar } = useVariantLinks()

const {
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
  handleStarToggle: persistStarToggle,
  handleQuickAcmgSelect: persistQuickAcmgSelect,
  hasAcmgEvidence,
  canCommentPerCase,
  handleAcmgEvidenceChange: persistAcmgEvidenceChange,
  handleCommentSave: persistCommentSave,
  getPerCaseCommentFor,
  getGlobalTimestamps,
  getPerCaseTimestamps
} = useAnnotationDialogs(
  toRef(props, 'caseId'),
  {
    getAcmgEvidence: props.annotationActions.getAcmgEvidence,
    toggleStar: props.annotationActions.toggleStar,
    setAcmgClassification: props.annotationActions.setAcmgClassification,
    setAcmgClassificationWithEvidence: props.annotationActions.setAcmgClassificationWithEvidence,
    upsertGlobalComment: props.annotationActions.upsertGlobalComment,
    upsertPerCaseComment: props.annotationActions.upsertPerCaseComment,
    getAnnotations: props.annotationActions.getAnnotations,
    toggleGlobalStar: props.annotationActions.toggleGlobalStar,
    setGlobalAcmgClassification: props.annotationActions.setGlobalAcmgClassification,
    setGlobalAcmgClassificationWithEvidence:
      props.annotationActions.setGlobalAcmgClassificationWithEvidence,
    getGlobalAcmgEvidence: props.annotationActions.getGlobalAcmgEvidence,
    getGlobalComment: props.annotationActions.getGlobalComment,
    getPerCaseComment: props.annotationActions.getPerCaseComment
  },
  effectiveScope
)

// A dialog edits what is stored, so it stays closed to input until that is loaded.
const {
  state: commentState,
  retry: retryComments,
  keepKnown: keepComment
} = useStoredAnnotations(
  () => storedTargetOf(selectedVariantForComment.value, props.caseId, props.annotationScope),
  { active: () => commentDialogOpen.value }
)
const storedGlobalComment = keepComment('global', () => {
  const v = selectedVariantForComment.value
  return v && props.annotationActions.getGlobalComment(v.chr, v.pos, v.ref, v.alt)
})
const storedPerCaseComment = keepComment('scoped', () =>
  canCommentPerCase.value ? getPerCaseCommentFor(selectedVariantForComment.value) : null
)

const {
  state: evidenceState,
  retry: retryEvidence,
  keepKnown: keepEvidence
} = useStoredAnnotations(
  () => storedTargetOf(selectedVariantForAcmg.value, props.caseId, props.annotationScope),
  { active: () => acmgEvidenceDialogRef.value?.isOpen === true }
)
const storedEvidenceJson = keepEvidence('scoped', () => acmgEvidenceJson.value)
const storedClassification = keepEvidence('scoped', () => acmgStoredClassification.value)

async function handleStarToggle(item: Parameters<typeof persistStarToggle>[0]): Promise<void> {
  await persistStarToggle(item)
  emit('changed')
}

async function handleQuickAcmgSelect(
  item: Parameters<typeof persistQuickAcmgSelect>[0],
  classification: Parameters<typeof persistQuickAcmgSelect>[1]
): Promise<void> {
  await persistQuickAcmgSelect(item, classification)
  emit('changed')
}

async function handleAcmgEvidenceChange(
  payload: Parameters<typeof persistAcmgEvidenceChange>[0]
): Promise<boolean> {
  const saved = await persistAcmgEvidenceChange(payload)
  emit('changed')
  return saved
}

async function handleCommentSave(payload: Parameters<typeof persistCommentSave>[0]): Promise<void> {
  await persistCommentSave(payload)
  if (payload.globalChanged || payload.perCaseChanged) emit('changed')
}

defineExpose({
  openCommentDialog,
  openAcmgEvidenceDialog,
  handleStarToggle,
  handleQuickAcmgSelect,
  hasAcmgEvidence
})
</script>
