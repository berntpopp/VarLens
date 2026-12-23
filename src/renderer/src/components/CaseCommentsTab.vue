<template>
  <div>
    <!-- Add comment form -->
    <v-card variant="outlined" class="mb-3">
      <v-card-text class="pa-3">
        <div class="d-flex ga-2 mb-2">
          <v-select
            v-model="newCategory"
            :items="COMMENT_CATEGORIES"
            label="Category"
            density="compact"
            variant="outlined"
            hide-details
            style="max-width: 200px"
          >
            <template #item="{ item, props: itemProps }">
              <v-list-item v-bind="itemProps">
                <template #prepend>
                  <v-icon
                    :color="
                      COMMENT_CATEGORY_COLORS[(item as unknown as { title: CommentCategory }).title]
                    "
                    size="small"
                  >
                    {{
                      COMMENT_CATEGORY_ICONS[(item as unknown as { title: CommentCategory }).title]
                    }}
                  </v-icon>
                </template>
              </v-list-item>
            </template>
          </v-select>
        </div>
        <v-textarea
          v-model="newContent"
          label="Add a comment..."
          :readonly="isCreating"
          density="compact"
          variant="outlined"
          hide-details
          rows="2"
          auto-grow
        />
        <div class="d-flex justify-end mt-2">
          <v-btn
            color="primary"
            size="small"
            :disabled="!newContent.trim()"
            :loading="isCreating"
            @click="handleCreate"
          >
            Add Comment
          </v-btn>
        </div>
      </v-card-text>
    </v-card>

    <!-- Loading state -->
    <div v-if="loading" class="d-flex justify-center py-4">
      <v-progress-circular indeterminate size="24" />
    </div>

    <!-- Comments list -->
    <template v-else>
      <div v-if="shownComments.length === 0" class="text-center text-medium-emphasis py-4">
        No comments yet
      </div>

      <v-card v-for="comment in shownComments" :key="comment.id" variant="outlined" class="mb-2">
        <v-card-text class="pa-3">
          <!-- Header -->
          <div class="d-flex align-center justify-space-between mb-1">
            <div class="d-flex align-center ga-2">
              <v-chip :color="COMMENT_CATEGORY_COLORS[comment.category]" size="x-small" label>
                <v-icon start size="x-small">
                  {{ COMMENT_CATEGORY_ICONS[comment.category] }}
                </v-icon>
                {{ comment.category }}
              </v-chip>
              <span class="text-caption text-medium-emphasis">
                {{ formatTimestamp(comment.created_at) }}
              </span>
              <span v-if="comment.updated_at" class="text-caption text-medium-emphasis font-italic">
                (edited)
              </span>
            </div>
            <div>
              <v-btn
                aria-label="Edit comment"
                :icon="mdiPencilOutline"
                size="x-small"
                variant="text"
                @click="startEdit(comment)"
              />
              <v-btn
                aria-label="Delete comment"
                :icon="mdiDeleteOutline"
                size="x-small"
                variant="text"
                color="error"
                @click="handleDelete(comment.id)"
              />
            </div>
          </div>

          <!-- Content (view or edit mode) -->
          <template v-if="edited?.id === comment.id">
            <v-textarea
              v-model="editContent"
              :readonly="isSaving"
              density="compact"
              variant="outlined"
              hide-details
              rows="2"
              auto-grow
              class="mt-2"
            />
            <CommentConflictNotice
              v-if="isConflict"
              :stored="stored?.content ?? null"
              @replace="replaceStored"
              @keep="cancelEdit"
            />
            <div v-else class="d-flex justify-end ga-2 mt-2">
              <v-btn size="x-small" variant="text" :disabled="isSaving" @click="cancelEdit"
                >Cancel</v-btn
              >
              <v-btn
                size="x-small"
                color="primary"
                :disabled="!editContent.trim()"
                :loading="isSaving"
                @click="handleUpdate"
              >
                Save
              </v-btn>
            </div>
          </template>
          <div v-else class="text-body-2" style="white-space: pre-wrap">
            {{ comment.content }}
          </div>
        </v-card-text>
      </v-card>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import CommentConflictNotice from './CommentConflictNotice.vue'
import {
  useCaseComments,
  COMMENT_CATEGORIES,
  COMMENT_CATEGORY_ICONS,
  COMMENT_CATEGORY_COLORS
} from '../composables/useCaseComments'
import { useOpenForm } from '../composables/useDialogClose'
import { useCommentDraft } from '../composables/useCommentDraft'
import type { CaseComment, CommentCategory } from '../../../shared/types/api'
import { mdiDeleteOutline, mdiPencilOutline } from '@mdi/js'
import { useSaveErrorSnack } from '../composables/useSaveErrorSnack'

const props = defineProps<{
  caseId: number
}>()

const {
  comments,
  isLoading: loading,
  createComment,
  updateComment,
  deleteComment
} = useCaseComments(() => props.caseId)
const reportSaveError = useSaveErrorSnack('comments')

// New comment form
const newCategory = ref<CommentCategory>('Clinical Note')
const newContent = ref('')
const isCreating = ref(false)

// Edit state
/** The comment being edited, as it was when its editor opened. */
const edited = shallowRef<CaseComment | null>(null)
const stored = computed(() => comments.value.find((comment) => comment.id === edited.value?.id))
const {
  text: editContent,
  seen,
  isConflict,
  open,
  markSeen
} = useCommentDraft(() => stored.value?.content ?? null)
const isSaving = ref(false)
useOpenForm({
  isSaving: () => isCreating.value || isSaving.value,
  isDirty: () =>
    newContent.value.trim() !== '' ||
    (edited.value !== null && editContent.value !== edited.value.content)
})

/** The edited comment stays, with the typed text, when somebody deletes it. */
const shownComments = computed(() => {
  const gone = stored.value === undefined ? edited.value : null
  if (gone === null) return comments.value
  const older = comments.value.filter((comment) => comment.created_at < gone.created_at)
  return [...comments.value.filter((comment) => !older.includes(comment)), gone, ...older]
})

async function handleCreate(): Promise<void> {
  if (!newContent.value.trim() || isCreating.value) return
  isCreating.value = true
  try {
    await createComment(newCategory.value, newContent.value.trim())
    newContent.value = ''
  } catch (error) {
    reportSaveError('save the comment', error)
  } finally {
    isCreating.value = false
  }
}

function startEdit(comment: CaseComment): void {
  edited.value = comment
  open(comment.content)
}

function cancelEdit(): void {
  edited.value = null
  open('')
}

watch(() => props.caseId, cancelEdit)

function replaceStored(): void {
  markSeen(stored.value?.content ?? null)
  void handleUpdate()
}

async function handleUpdate(): Promise<void> {
  const comment = edited.value
  const content = editContent.value.trim()
  if (comment === null || content === '' || isSaving.value) return
  isSaving.value = true
  try {
    // Deleted meanwhile, and the user wants the typed text all the same.
    if (stored.value === undefined) await createComment(comment.category, content)
    else await updateComment(comment.id, content, seen.value)
    if (edited.value === comment) cancelEdit()
  } catch (error) {
    reportSaveError('save the comment', error)
  } finally {
    isSaving.value = false
  }
}

async function handleDelete(commentId: number): Promise<void> {
  try {
    await deleteComment(commentId)
  } catch (error) {
    reportSaveError('delete the comment', error)
  }
}

function formatTimestamp(ts: number): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(ts))
}
</script>
