<template>
  <div class="inline-editable">
    <!-- Display mode -->
    <div v-if="readonly" class="d-flex align-center">
      <span :class="{ 'text-muted': !modelValue }">{{
        modelValue || EMPTY_VALUE_PLACEHOLDER
      }}</span>
    </div>
    <div
      v-else-if="!isEditing"
      ref="triggerRef"
      class="editable-text d-flex align-center"
      role="button"
      tabindex="0"
      :aria-disabled="disabled || undefined"
      @click="startEdit"
      @keydown.enter.prevent.stop="startEdit"
      @keydown.space.prevent.stop="startEdit"
    >
      <span :class="{ 'text-muted': !modelValue }">
        {{ modelValue || placeholder }}
      </span>
      <v-icon size="x-small" class="edit-icon ml-1" :icon="mdiPencil" />
    </div>

    <!-- Edit mode -->
    <template v-else>
      <v-textarea
        ref="inputRef"
        v-model="text"
        auto-grow
        rows="2"
        variant="outlined"
        density="compact"
        hide-details
        :loading="loading"
        @focus="isFocused = true"
        @blur="handleBlur"
        @keydown.escape.stop="cancelEdit"
      />
      <CommentConflictNotice
        v-if="isConflict"
        :stored="modelValue"
        @replace="replaceStored"
        @keep="cancelEdit"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, nextTick, watch } from 'vue'
import { mdiPencil } from '@mdi/js'
import { useCommentDraft, type SeenComments } from '../composables/useCommentDraft'
import { useUnsavedEdit } from '../composables/useUnsavedEdit'
import CommentConflictNotice from './CommentConflictNotice.vue'
import { COMMENT_PLACEHOLDERS } from '../config/commentConfig'
import { EMPTY_VALUE_PLACEHOLDER } from '../config/displayConfig'

interface Props {
  modelValue: string | null
  placeholder?: string
  /** Names the text where it is not in view, e.g. in the question about unsaved text. */
  label?: string
  /** It belongs to one case. */
  perCase?: boolean
  loading?: boolean
  /** Display only (e.g. viewer role): no edit affordance. */
  readonly?: boolean
  /** Cannot be opened for editing now (e.g. the stored text is not loaded yet). */
  disabled?: boolean
  /** Saves the value; the editor stays open, text kept, unless it resolves true. */
  save?: (value: string | null, seen: SeenComments) => Promise<boolean>
}

const props = withDefaults(defineProps<Props>(), {
  placeholder: COMMENT_PLACEHOLDERS.default,
  label: 'A text',
  perCase: false,
  loading: false,
  readonly: false,
  disabled: false,
  save: undefined
})

const emit = defineEmits<{
  'update:modelValue': [value: string | null]
}>()

const isEditing = ref(false)
const {
  text,
  value: typed,
  seen,
  isUntouched,
  isConflict,
  open,
  markSeen
} = useCommentDraft(() => props.modelValue)
const inputRef = ref<HTMLTextAreaElement | null>(null)
const isFocused = ref(false)
const triggerRef = ref<HTMLElement | null>(null)

const startEdit = () => {
  if (props.disabled) return
  isEditing.value = true
  open()
  nextTick(() => {
    inputRef.value?.focus()
  })
}

/** Texts on their way to the database. */
const saving: Array<string | null> = []
useUnsavedEdit(
  () => (isEditing.value && (!isUntouched.value || saving.length > 0) ? props.label : null),
  () => props.perCase
)
const isBeingSaved = (value: string | null): boolean =>
  saving.length > 0 && saving[saving.length - 1] === value

const saveEdit = async () => {
  // Escape cancels before the textarea unmounts; its blur must not save the discarded text
  if (!isEditing.value) return
  const value = typed.value
  // The save on its way closes the editor once it succeeded; a conflict is for the user to solve.
  if (isBeingSaved(value) || isConflict.value) return
  if (saving.length === 0 && isUntouched.value) {
    isEditing.value = false
    return
  }
  if (props.save) {
    const known = seen.value
    markSeen(value)
    saving.push(value)
    const isSaved = await props
      .save(value, known)
      .finally(() => saving.splice(saving.indexOf(value), 1))
    await nextTick()
    // Not answered in time, but stored all the same?
    if (!isSaved && props.modelValue !== value) return
    // Typed on meanwhile: the next blur saves that.
    if (typed.value !== value) return
  } else {
    emit('update:modelValue', value)
  }
  isEditing.value = false
}

const handleBlur = () => {
  isFocused.value = false
  void saveEdit()
}

// A save that was not answered in time turned out to be stored.
watch(
  () => props.modelValue,
  (stored) => {
    if (!isEditing.value || saving.length > 0 || stored !== typed.value) return
    if (!isFocused.value) isEditing.value = false
  }
)

const replaceStored = () => {
  markSeen(props.modelValue)
  void saveEdit()
}

// Escape only cancels the edit (.stop keeps it from closing the panel) and hands focus back
const cancelEdit = () => {
  isEditing.value = false
  nextTick(() => triggerRef.value?.focus())
}
</script>

<style scoped>
.editable-text {
  cursor: pointer;
  padding: 4px 8px;
  border-radius: 4px;
  min-height: 32px;
}

.editable-text:hover {
  background: color-mix(in srgb, rgb(var(--v-theme-primary)) 5%, transparent);
}

.edit-icon {
  opacity: 0;
  transition: opacity 0.15s;
}

.editable-text:hover .edit-icon {
  opacity: 0.6;
}
</style>
