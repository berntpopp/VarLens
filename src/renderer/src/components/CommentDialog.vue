<template>
  <v-dialog
    :model-value="modelValue"
    max-width="500"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-card>
      <v-card-title>
        <v-icon class="mr-2" :icon="mdiCommentTextOutline" />
        Variant Comments
      </v-card-title>

      <v-card-text>
        <StoredAnnotationNotice v-if="!editable" :state="storedState" @retry="emit('retry')" />
        <v-tabs v-model="activeTab">
          <v-tab value="global">Global</v-tab>
          <v-tab v-if="perCaseEditable" value="perCase">This Case</v-tab>
        </v-tabs>

        <v-window v-model="activeTab">
          <!-- Global comment tab -->
          <v-window-item value="global">
            <v-textarea
              v-model="globalDraft.text.value"
              :disabled="!editable"
              label="Global comment (visible across all cases)"
              rows="4"
              variant="outlined"
              class="mt-4"
            />
            <CommentConflictNotice
              v-if="globalDraft.isConflict.value"
              :stored="globalComment"
              @replace="globalDraft.markSeen(globalComment)"
              @keep="globalDraft.open()"
            />
            <div v-if="globalTimestamps" class="text-body-small text-muted mt-1">
              Created: {{ formatTimestamp(globalTimestamps.created_at) }}
              <span v-if="globalTimestamps.updated_at !== globalTimestamps.created_at">
                | Updated: {{ formatTimestamp(globalTimestamps.updated_at) }}
              </span>
            </div>
          </v-window-item>

          <!-- Per-case comment tab -->
          <v-window-item v-if="perCaseEditable" value="perCase">
            <v-textarea
              v-model="perCaseDraft.text.value"
              :disabled="!editable"
              label="Case-specific comment"
              rows="4"
              variant="outlined"
              class="mt-4"
            />
            <CommentConflictNotice
              v-if="perCaseDraft.isConflict.value"
              :stored="perCaseComment"
              @replace="perCaseDraft.markSeen(perCaseComment)"
              @keep="perCaseDraft.open()"
            />
            <div v-if="perCaseTimestamps" class="text-body-small text-muted mt-1">
              Created: {{ formatTimestamp(perCaseTimestamps.created_at) }}
              <span v-if="perCaseTimestamps.updated_at !== perCaseTimestamps.created_at">
                | Updated: {{ formatTimestamp(perCaseTimestamps.updated_at) }}
              </span>
            </div>
          </v-window-item>
        </v-window>
      </v-card-text>

      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="handleCancel">Cancel</v-btn>
        <v-btn
          v-if="canWrite"
          color="primary"
          variant="flat"
          :disabled="!editable || hasConflict"
          @click="handleSave"
        >
          Save
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { mdiCommentTextOutline } from '@mdi/js'
import { usePermissions } from '../composables/usePermissions'
import type { StoredAnnotationState } from '../composables/useStoredAnnotation'
import { useCommentDraft, type SeenComments } from '../composables/useCommentDraft'
import CommentConflictNotice from './CommentConflictNotice.vue'
import StoredAnnotationNotice from './StoredAnnotationNotice.vue'

interface Props {
  modelValue: boolean
  globalComment: string | null
  perCaseComment: string | null
  globalTimestamps: { created_at: number; updated_at: number } | null
  perCaseTimestamps: { created_at: number; updated_at: number } | null
  /**
   * The comment can be stored for one case: false in the cohort view and in
   * the "All" annotation scope, which write global annotations only.
   */
  perCaseEditable: boolean
  /** Whether the comments above are known; until then they are not editable. */
  storedState: StoredAnnotationState
}

const props = defineProps<Props>()
const { canWrite } = usePermissions()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  retry: []
  save: [
    data: {
      globalComment: string | null
      perCaseComment: string | null
      globalChanged: boolean
      perCaseChanged: boolean
      globalSeen: SeenComments
      perCaseSeen: SeenComments
      /** The dialog holds other text by now: it must stay open. */
      isTypedOn: () => boolean
    }
  ]
}>()

// Local state for editing
const activeTab = ref<'global' | 'perCase'>('global')
const globalDraft = useCommentDraft(() => props.globalComment)
const perCaseDraft = useCommentDraft(() => props.perCaseComment)
const hasConflict = computed(
  () => globalDraft.isConflict.value || (props.perCaseEditable && perCaseDraft.isConflict.value)
)

/** The fields hold this opening's stored comments. */
const editable = ref(false)

// Filled once per opening, as soon as the stored comments are known: a later
// load must not replace what the user is typing.
watch(
  () => [props.modelValue, props.storedState] as const,
  ([open, state], old) => {
    if (!open) return
    if (old?.[0] !== true) {
      activeTab.value = 'global'
      editable.value = false
      globalDraft.open(null)
      perCaseDraft.open(null)
    }
    if (editable.value || state !== 'ready') return
    globalDraft.open()
    perCaseDraft.open()
    editable.value = true
  },
  { immediate: true }
)

// Format timestamp for display
const formatTimestamp = (timestamp: number): string => {
  return new Date(timestamp).toLocaleString()
}

// Handle cancel - close dialog without saving
const handleCancel = () => {
  emit('update:modelValue', false)
}

// Handle save - emit changes and close dialog
const handleSave = () => {
  if (!editable.value || hasConflict.value) return
  const globalChanged = !globalDraft.isUntouched.value
  const perCaseChanged = props.perCaseEditable && !perCaseDraft.isUntouched.value
  const data = {
    globalComment: globalDraft.value.value,
    perCaseComment: perCaseDraft.value.value,
    globalChanged,
    perCaseChanged,
    globalSeen: globalDraft.seen.value,
    perCaseSeen: perCaseDraft.seen.value,
    isTypedOn: () =>
      globalDraft.value.value !== data.globalComment ||
      perCaseDraft.value.value !== data.perCaseComment
  }
  if (globalChanged) globalDraft.markSeen(data.globalComment)
  if (perCaseChanged) perCaseDraft.markSeen(data.perCaseComment)
  emit('save', data)
}
</script>
