<template>
  <div class="mb-3">
    <div class="d-flex align-start">
      <span class="text-body-medium text-muted mr-2 mt-2" style="min-width: 60px">Age</span>
      <DecimalField
        v-model:invalid="ageField.isInvalid.value"
        :model-value="ageField.shown.value"
        lazy
        :min="0"
        style="max-width: 120px"
        placeholder="Years"
        aria-label="Age in years"
        @focusin="ageField.isFocused.value = true"
        @focusout="ageField.isFocused.value = false"
        @update:model-value="ageField.commit($event ?? null)"
      />
      <span class="text-body-medium text-muted mx-2 mt-2">DOB</span>
      <v-text-field
        :model-value="dobField.shown.value"
        type="date"
        aria-label="Date of birth"
        density="compact"
        variant="outlined"
        hide-details="auto"
        :error-messages="dobField.isInvalid.value ? 'Enter a full date.' : ''"
        style="max-width: 170px"
        @focusin="dobField.isFocused.value = true"
        @focusout="dobField.isFocused.value = false"
        @blur="commitDob"
        @keydown.enter="commitDob"
      />
    </div>
    <CommentConflictNotice
      v-if="ageField.isConflict.value"
      what="age"
      :stored="age === null ? null : String(age)"
      @replace="ageField.replaceStored"
      @keep="ageField.keepStored"
    />
    <CommentConflictNotice
      v-if="dobField.isConflict.value"
      what="date of birth"
      :stored="dateOfBirth"
      @replace="dobField.replaceStored"
      @keep="dobField.keepStored"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * Age and date of birth of one case. Both are saved on Enter or when the field
 * is left. A value that somebody else stores meanwhile does not replace what
 * is being typed; the user then decides which one stays.
 */
import { computed, ref, watch, type Ref } from 'vue'
import CommentConflictNotice from '../CommentConflictNotice.vue'
import DecimalField from '../filters/DecimalField.vue'
import { useCommentDraft, type SeenComments } from '../../composables/useCommentDraft'
import { useUnsavedEdit } from '../../composables/useUnsavedEdit'

const props = defineProps<{
  age: number | null
  dateOfBirth: string | null
  /** Refused when another value than a `seen` one is stored. */
  saveAge: (age: number | null, seen: SeenComments) => Promise<unknown>
  saveDateOfBirth: (date: string | null, seen: SeenComments) => Promise<unknown>
}>()

function useField<T extends number | string>(
  label: string,
  stored: () => T | null,
  save: (value: T | null, seen: SeenComments) => Promise<unknown>
) {
  const textOf = (value: T | null): string | null => (value === null ? null : String(value))
  const draft = useCommentDraft(() => textOf(stored()))
  const shown = ref(stored()) as Ref<T | null>
  const isFocused = ref(false)
  const isInvalid = ref(false)
  const isSaving = ref(false)
  draft.open()
  useUnsavedEdit(
    () => (isInvalid.value || draft.isConflict.value || isSaving.value ? label : null),
    () => true
  )

  const isInUse = computed(
    () => isFocused.value || isInvalid.value || isSaving.value || draft.isConflict.value
  )
  function showStored(): void {
    draft.open()
    shown.value = stored()
  }
  watch([stored, isInUse], () => {
    if (!isInUse.value) showStored()
  })

  async function commit(value: T | null): Promise<void> {
    const text = textOf(value)
    // Left again without a new value: the user still has to decide.
    if (draft.isConflict.value && text === draft.value.value) return
    draft.text.value = text ?? ''
    shown.value = value
    if (draft.isUntouched.value) return
    const seen = draft.seen.value
    draft.markSeen(text)
    isSaving.value = true
    await save(value, seen).finally(() => (isSaving.value = false))
  }

  return {
    shown,
    isFocused,
    isInvalid,
    isConflict: computed(() => draft.isConflict.value && !isSaving.value),
    commit,
    keepStored: showStored,
    replaceStored: (): void => {
      const value = shown.value
      draft.markSeen(textOf(stored()))
      void commit(value)
    }
  }
}

const ageField = useField(
  'Age',
  () => props.age,
  (age, seen) => props.saveAge(age, seen)
)
const dobField = useField(
  'Date of birth',
  () => props.dateOfBirth,
  (date, seen) => props.saveDateOfBirth(date, seen)
)

/** A date being typed is '' or a wrong year. */
function commitDob(event: Event): void {
  const { value, validity } = event.target as HTMLInputElement
  dobField.isInvalid.value = validity.badInput
  if (!validity.badInput) void dobField.commit(value === '' ? null : value)
}
</script>
