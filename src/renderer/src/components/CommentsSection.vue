<template>
  <div class="comments-section">
    <h3 class="text-title-small mb-2">Comments</h3>
    <StoredAnnotationNotice v-if="hasFailed" state="failed" @retry="retry" />

    <!-- Global comment -->
    <div class="comment-block mb-3">
      <div class="d-flex align-center justify-space-between mb-1">
        <span class="text-body-small font-weight-medium">Global Comment</span>
        <v-btn
          v-if="globalComment && canWrite"
          aria-label="Delete global comment"
          icon
          size="x-small"
          variant="text"
          color="error"
          @click="confirmDeleteGlobal"
        >
          <v-icon size="small" :icon="mdiDelete" />
        </v-btn>
      </div>
      <!-- Keyed by row: an editor kept open by a failed save must not follow to the next one -->
      <InlineEditableText
        :key="editorKey"
        :model-value="globalComment"
        :label="`Global comment on ${variantName}`"
        :placeholder="placeholder(globalNote, COMMENT_PLACEHOLDERS.global)"
        :disabled="globalNote.state.value !== 'ready'"
        :loading="globalSaving"
        :readonly="!canWrite"
        :save="saveGlobal"
      />
      <div v-if="globalTimestamps" class="text-body-small text-muted mt-1">
        {{ formatTimestamp(globalTimestamps.created_at) }}
        <span v-if="globalTimestamps.updated_at !== globalTimestamps.created_at">
          (edited {{ formatTimestamp(globalTimestamps.updated_at) }})
        </span>
      </div>
    </div>

    <!-- Per-case comment (only in case mode) -->
    <div v-if="mode === 'case' && caseId" class="comment-block">
      <div class="d-flex align-center justify-space-between mb-1">
        <span class="text-body-small font-weight-medium">Case Comment</span>
        <v-btn
          v-if="perCaseComment && canWrite"
          aria-label="Delete case comment"
          icon
          size="x-small"
          variant="text"
          color="error"
          @click="confirmDeletePerCase"
        >
          <v-icon size="small" :icon="mdiDelete" />
        </v-btn>
      </div>
      <!-- Keyed by row: an editor kept open by a failed save must not follow to the next one -->
      <InlineEditableText
        :key="editorKey"
        :model-value="perCaseComment"
        :label="`Case comment on ${variantName}`"
        per-case
        :placeholder="placeholder(caseNote, COMMENT_PLACEHOLDERS.perCase)"
        :disabled="caseNote.state.value !== 'ready'"
        :loading="perCaseSaving"
        :readonly="!canWrite"
        :save="savePerCase"
      />
      <div v-if="perCaseTimestamps" class="text-body-small text-muted mt-1">
        {{ formatTimestamp(perCaseTimestamps.created_at) }}
        <span v-if="perCaseTimestamps.updated_at !== perCaseTimestamps.created_at">
          (edited {{ formatTimestamp(perCaseTimestamps.updated_at) }})
        </span>
      </div>
    </div>

    <!-- Delete confirmation dialog -->
    <v-dialog v-model="deleteDialogOpen" max-width="300">
      <v-card>
        <v-card-title class="text-title-large">Delete Comment</v-card-title>
        <v-card-text>
          Are you sure you want to delete this {{ deleteTarget }} comment?
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="deleteDialogOpen = false">Cancel</v-btn>
          <v-btn color="error" variant="flat" @click="executeDelete">Delete</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, type Ref } from 'vue'
import { commentOptions, useAnnotationSaver } from '../composables/useAnnotations'
import { buildGetter } from '../composables/annotation-scope'
import {
  annotationTimestamps,
  caseRow,
  globalRow,
  rowKey,
  shownAnnotation,
  variantKey,
  type AnnotationRowRef
} from '../composables/annotation-cache'
import { useStoredAnnotation, type StoredAnnotation } from '../composables/useStoredAnnotation'
import { normalizedComment, type SeenComments } from '../composables/useCommentDraft'
import InlineEditableText from './InlineEditableText.vue'
import StoredAnnotationNotice from './StoredAnnotationNotice.vue'
import { COMMENT_PLACEHOLDERS } from '../config/commentConfig'
import type { Variant } from '../../../shared/types/api'
import type { CohortVariant } from '../../../shared/types/cohort'
import { mdiDelete } from '@mdi/js'
import { usePermissions } from '../composables/usePermissions'

interface Props {
  variant: Variant | CohortVariant
  caseId: number | null
  mode: 'case' | 'cohort'
}

const props = defineProps<Props>()
const { canWrite } = usePermissions()

const save = useAnnotationSaver()
const build = buildGetter({})

const globalSaving = ref(false)
const perCaseSaving = ref(false)
const deleteDialogOpen = ref(false)
const deleteTarget = ref<'global' | 'case'>('global')

const globalTarget = computed(() => globalRow(build(), props.variant))
/** A cohort row has no annotation of one case. */
const caseTarget = computed(() => {
  const { mode, caseId, variant } = props
  return mode === 'case' && caseId !== null && 'id' in variant && typeof variant.id === 'number'
    ? caseRow(caseId, variant.id, variant)
    : null
})
const globalNote = useStoredAnnotation(() => globalTarget.value)
const caseNote = useStoredAnnotation(() => caseTarget.value)
const hasFailed = computed(() =>
  [globalNote, caseNote].some(({ state }) => state.value === 'failed')
)
const retry = (): void => {
  void globalNote.retry()
  void caseNote.retry()
}

/**
 * The row edited here: sibling rows of one case share their coordinates. A
 * case row does not name its build, which may only become known while the user
 * is typing.
 */
const editorKey = computed(() => {
  const { variant } = props
  if (caseTarget.value !== null) return rowKey(caseTarget.value)
  return `${'genome_build' in variant ? variant.genome_build : ''}:${variantKey(variant)}`
})
const variantName = computed(() => {
  const { chr, pos, ref: reference, alt } = props.variant
  return `${chr}:${pos} ${reference}>${alt}`
})
// A question about one row's comment must not be answered for another's.
watch(editorKey, () => (deleteDialogOpen.value = false))

/** "Add a comment" only once it is known that there is none. */
const placeholder = ({ state }: StoredAnnotation, add: string): string =>
  state.value === 'ready' ? add : COMMENT_PLACEHOLDERS[state.value]

const globalComment = computed(() => globalNote.stored.value?.global_comment ?? null)
const perCaseComment = computed(() => caseNote.stored.value?.per_case_comment ?? null)
const globalTimestamps = computed(() => annotationTimestamps(globalNote.stored.value))
const perCaseTimestamps = computed(() => annotationTimestamps(caseNote.stored.value))

/**
 * Bound to the row the editor was rendered for, so a late blur still saves on
 * that one. Resolves false when nothing was saved: the editor keeps the text.
 */
const saverOf =
  (
    row: AnnotationRowRef | null,
    field: 'global_comment' | 'per_case_comment',
    saving: Ref<boolean>
  ) =>
  async (text: string | null, seen: SeenComments): Promise<boolean> => {
    saving.value = true
    try {
      return await save(row, { [field]: text }, 'comment', commentOptions(field, seen))
    } finally {
      saving.value = false
    }
  }
const saveGlobal = computed(() => saverOf(globalTarget.value, 'global_comment', globalSaving))
const savePerCase = computed(() => saverOf(caseTarget.value, 'per_case_comment', perCaseSaving))

// Delete confirmation
/** The comment in question, as it was when the question was asked. */
let deleteShown: string | null = null

/** Without what somebody else changed just now. */
const commentAsRead = (
  row: AnnotationRowRef | null,
  field: 'global_comment' | 'per_case_comment',
  now: string | null
): string | null => {
  const shown = row === null ? undefined : shownAnnotation(row)[0]
  return shown === undefined ? now : (shown?.[field] ?? null)
}

const confirmDeleteGlobal = () => {
  deleteTarget.value = 'global'
  deleteShown = commentAsRead(globalTarget.value, 'global_comment', globalComment.value)
  deleteDialogOpen.value = true
}

const confirmDeletePerCase = () => {
  deleteTarget.value = 'case'
  deleteShown = commentAsRead(caseTarget.value, 'per_case_comment', perCaseComment.value)
  deleteDialogOpen.value = true
}

const executeDelete = async () => {
  deleteDialogOpen.value = false
  const saver = deleteTarget.value === 'global' ? saveGlobal : savePerCase
  await saver.value(null, new Set([normalizedComment(deleteShown)]))
}

// Format timestamp for display
const formatTimestamp = (timestamp: number): string => {
  return new Date(timestamp).toLocaleString()
}
</script>
