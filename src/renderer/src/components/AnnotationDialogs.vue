<template>
  <v-snackbar v-model="snackbar.visible" :color="snackbar.color" :timeout="3000" location="bottom">
    {{ snackbar.message }}
  </v-snackbar>

  <CommentDialog
    v-model="commentDialogOpen"
    :global-comment="comments.global"
    :per-case-comment="comments.perCase"
    :stored-state="commentState"
    :global-timestamps="comments.globalTimestamps"
    :per-case-timestamps="comments.perCaseTimestamps"
    :per-case-editable="canCommentPerCase"
    @save="handleCommentSave"
    @retry="retryComments"
  />

  <AcmgEvidenceDialog
    ref="acmgEvidenceDialogRef"
    :evidence-json="evidence.stored.value?.acmg_evidence ?? null"
    :stored-classification="evidence.stored.value?.acmg_classification ?? null"
    :stored-state="evidence.state.value"
    :variant-data="acmgVariantData"
    :variant-label="acmgVariantLabel"
    :variant-cdna="selectedVariantForAcmg?.cdna ?? null"
    :variant-aa-change="selectedVariantForAcmg?.aa_change ?? null"
    :save="handleAcmgEvidenceChange"
    @retry="evidence.retry"
  />
</template>

<script setup lang="ts">
import { toRef } from 'vue'
import CommentDialog from './CommentDialog.vue'
import AcmgEvidenceDialog from './AcmgEvidenceDialog.vue'
import { useAnnotationDialogs, type AnnotationActions } from '../composables/useAnnotationDialogs'
import { buildGetter } from '../composables/annotation-scope'
import { useVariantLinks } from '../composables/useVariantLinks'
import type { AnnotationScope } from '../../../shared/types/annotations'

interface Props {
  caseId: number | null
  annotationScope?: AnnotationScope
  annotationActions: AnnotationActions
}

const props = withDefaults(defineProps<Props>(), {
  annotationScope: 'case'
})

const emit = defineEmits<{
  changed: []
}>()

const { snackbar } = useVariantLinks()

const {
  commentDialogOpen,
  selectedVariantForAcmg,
  // @ts-expect-error - used as a template ref
  acmgEvidenceDialogRef,
  comments,
  commentState,
  retryComments,
  evidence,
  acmgVariantData,
  acmgVariantLabel,
  openCommentDialog,
  openAcmgEvidenceDialog,
  handleStarToggle: persistStarToggle,
  handleQuickAcmgSelect: persistQuickAcmgSelect,
  hasAcmgEvidence,
  canCommentPerCase,
  handleAcmgEvidenceChange: persistAcmgEvidenceChange,
  handleCommentSave: persistCommentSave
} = useAnnotationDialogs(
  toRef(props, 'caseId'),
  props.annotationActions,
  toRef(props, 'annotationScope'),
  buildGetter({})
)

async function handleStarToggle(item: Parameters<typeof persistStarToggle>[0]): Promise<void> {
  await persistStarToggle(item)
  emit('changed')
}

async function handleQuickAcmgSelect(
  item: Parameters<typeof persistQuickAcmgSelect>[0],
  classification: Parameters<typeof persistQuickAcmgSelect>[1],
  shown?: Parameters<typeof persistQuickAcmgSelect>[2]
): Promise<void> {
  await persistQuickAcmgSelect(item, classification, shown)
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
