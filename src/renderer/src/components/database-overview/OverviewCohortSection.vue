<template>
  <div class="mb-4">
    <div
      class="text-title-small mb-2 d-flex align-center cursor-pointer"
      @click="expanded = !expanded"
    >
      <v-icon size="small" class="mr-1" :icon="expanded ? mdiChevronDown : mdiChevronRight" />
      <v-icon size="small" class="mr-1" :icon="mdiAccountMultiple" />
      Cohort Groups ({{ cohortGroups.length }})
    </div>

    <v-expand-transition>
      <div v-show="expanded">
        <v-list v-if="cohortGroups.length > 0" density="compact">
          <v-list-item v-for="group in cohortGroups" :key="group.id">
            <v-list-item-title>{{ group.name }}</v-list-item-title>
            <v-list-item-subtitle v-if="group.description">
              {{ group.description }}
            </v-list-item-subtitle>

            <template #append>
              <v-chip
                size="x-small"
                variant="tonal"
                :color="group.member_count === 0 ? 'warning' : 'primary'"
              >
                <v-icon
                  v-if="group.member_count === 0"
                  size="x-small"
                  start
                  :icon="mdiAlertCircleOutline"
                />
                {{ group.member_count }}
                {{ group.member_count === 1 ? 'member' : 'members' }}
              </v-chip>
              <v-btn
                aria-label="Edit cohort"
                :icon="mdiPencil"
                size="x-small"
                variant="text"
                class="ml-1"
                @click.stop="startEditCohort(group)"
              />
              <v-btn
                aria-label="Delete cohort"
                :icon="mdiDelete"
                size="x-small"
                variant="text"
                color="error"
                class="ml-1"
                @click.stop="confirmDeleteCohort(group)"
              />
            </template>
          </v-list-item>
        </v-list>

        <!-- Inline edit form -->
        <v-expand-transition>
          <!-- Closed after the save: nothing typed meanwhile would be kept. -->
          <v-card
            v-if="editingCohort !== null"
            variant="outlined"
            class="mt-2 mx-2"
            :inert="cohortSaving"
          >
            <v-card-text>
              <div class="text-title-small mb-3">Edit "{{ editingCohort.name }}"</div>
              <v-text-field
                v-model="cohortEditForm.name"
                label="Group Name"
                variant="outlined"
                density="compact"
                :error-messages="cohortNameError"
                class="mb-3"
                maxlength="100"
                counter
              />
              <CommentConflictNotice
                v-if="nameDraft.isConflict.value"
                what="group name"
                :stored="storedGroup?.name ?? null"
                @replace="replaceStored(nameDraft, storedGroup?.name)"
                @keep="nameDraft.open()"
              />
              <v-text-field
                v-model="cohortEditForm.description"
                label="Description (optional)"
                variant="outlined"
                density="compact"
                class="mb-3"
                maxlength="500"
                counter
              />
              <CommentConflictNotice
                v-if="descriptionDraft.isConflict.value"
                what="description"
                :stored="storedGroup?.description ?? null"
                @replace="replaceStored(descriptionDraft, storedGroup?.description)"
                @keep="descriptionDraft.open()"
              />
              <DeletedNotice v-if="listedGroup === undefined" what="group" />
              <div class="d-flex ga-2">
                <v-btn
                  color="primary"
                  variant="flat"
                  size="small"
                  :loading="cohortSaving"
                  :disabled="!isCohortFormValid || hasConflict || listedGroup === undefined"
                  @click="saveCohortEdit"
                >
                  Save
                </v-btn>
                <v-btn variant="outlined" size="small" @click="cancelCohortEdit"> Cancel </v-btn>
              </div>
            </v-card-text>
          </v-card>
        </v-expand-transition>

        <div v-if="cohortGroups.length === 0" class="text-medium-emphasis text-body-medium py-4">
          No cohort groups defined.
        </div>
      </div>
    </v-expand-transition>
  </div>

  <!-- Delete Cohort Confirmation Dialog -->
  <v-dialog v-model="cohortDeleteDialog" max-width="400">
    <v-card>
      <v-card-title>Delete Cohort Group?</v-card-title>
      <v-card-text>
        <p>
          Are you sure you want to delete
          <strong>{{ cohortToDelete?.name }}</strong>?
        </p>
        <p v-if="cohortToDelete && cohortToDelete.member_count > 0" class="text-warning mt-2">
          <v-icon :icon="mdiAlert" size="small" class="mr-1" />
          This group has {{ cohortToDelete.member_count }}
          {{ cohortToDelete.member_count === 1 ? 'case' : 'cases' }} assigned. Deleting it will
          unlink all cases from this group.
        </p>
        <p
          v-else-if="cohortToDelete && cohortToDelete.member_count === 0"
          class="text-medium-emphasis mt-2"
        >
          This group has no members.
        </p>
        <p class="text-medium-emphasis mt-2">This action cannot be undone.</p>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="cohortDeleteDialog = false">Cancel</v-btn>
        <v-btn color="error" variant="flat" :loading="cohortDeleting" @click="executeDeleteCohort">
          Delete
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <!-- Error snackbar (mirrors PanelManagerDialog's errorSnackbar/errorSnackbarText pattern) -->
  <v-snackbar v-model="errorSnackbar" color="error" :timeout="6000" location="bottom">
    {{ errorSnackbarText }}
    <template #actions>
      <v-btn variant="text" @click="errorSnackbar = false">Close</v-btn>
    </template>
  </v-snackbar>
</template>

<script setup lang="ts">
import { ref, computed, reactive, watch } from 'vue'
import type { OverviewCohortGroup } from '../../../../shared/types/database-overview'
import { useApiService } from '../../composables/useApiService'
import { expectedOf, useCommentDraft } from '../../composables/useCommentDraft'
import { useOpenForm } from '../../composables/useDialogClose'
import { asRead, useReadValue, withRow } from '../../composables/read-values'
import DeletedNotice from '../DeletedNotice.vue'
import CommentConflictNotice from '../CommentConflictNotice.vue'
import {
  mdiAccountMultiple,
  mdiAlert,
  mdiAlertCircleOutline,
  mdiChevronDown,
  mdiChevronRight,
  mdiDelete,
  mdiPencil
} from '@mdi/js'
import { notSaved, unwrapDeleted, unwrapSaved } from '../../composables/refused-saves'
import { logService } from '../../services/LogService'
import { formatError } from '../../utils/ipc-result'
import { isIpcError } from '../../../../shared/types/errors'
import type { ExpectedValues } from '../../../../shared/types/expected-values'

const props = defineProps<{
  cohortGroups: OverviewCohortGroup[]
}>()

const emit = defineEmits<{
  /** Emitted after a cohort is saved or deleted, so parent can reload data */
  refresh: []
}>()

const { api } = useApiService()

const shownGroups = useReadValue(() => props.cohortGroups)
const expanded = ref(true)

// Cohort edit state
const editingCohort = ref<OverviewCohortGroup | null>(null)
/** The edited group in the list; undefined once somebody deleted it. */
const listedGroup = computed(() => props.cohortGroups.find((g) => g.id === editingCohort.value?.id))
/** The edited group as it is stored now; as it was, once somebody deleted it. */
const storedGroup = computed(() => listedGroup.value ?? editingCohort.value)
const nameDraft = useCommentDraft(() => storedGroup.value?.name ?? null)
const descriptionDraft = useCommentDraft(() => storedGroup.value?.description ?? null)
const cohortEditForm = reactive({ name: nameDraft.text, description: descriptionDraft.text })
// What the user has not changed follows the database.
for (const draft of [nameDraft, descriptionDraft]) {
  watch(storedGroup, () => draft.isUntouched.value && draft.open())
}
const cohortSaving = ref(false)
useOpenForm({
  isSaving: () => cohortSaving.value,
  isDirty: () =>
    editingCohort.value !== null &&
    !(nameDraft.isUntouched.value && descriptionDraft.isUntouched.value)
})

// Cohort delete state
const cohortDeleteDialog = ref(false)
const cohortToDelete = ref<OverviewCohortGroup | null>(null)
const cohortDeleting = ref(false)

// Error feedback for failed edit/delete IPC calls
const errorSnackbar = ref(false)
const errorSnackbarText = ref('')

/** Extract a user-facing message from a caught IPC/JS error. */
function describeError(err: unknown): string {
  return isIpcError(err) ? (err.userMessage ?? err.message) : formatError(err)
}

// Cohort name validation
const cohortNameError = computed(() => {
  if (editingCohort.value !== null && cohortEditForm.name.trim() === '') {
    return 'Group name is required'
  }
  const trimmedName = cohortEditForm.name.trim().toLowerCase()
  if (editingCohort.value) {
    const duplicate = props.cohortGroups.find(
      (g) => g.name.toLowerCase() === trimmedName && g.id !== editingCohort.value!.id
    )
    if (duplicate) {
      return 'A group with this name already exists'
    }
  }
  return ''
})

/** While a field was changed meanwhile, only its notice's buttons work. */
const hasConflict = computed(() => nameDraft.isConflict.value || descriptionDraft.isConflict.value)

const isCohortFormValid = computed(() => {
  return cohortEditForm.name.trim() !== '' && cohortNameError.value === ''
})

/** Start editing a cohort group */
function startEditCohort(group: OverviewCohortGroup): void {
  editingCohort.value = group
  nameDraft.open(group.name)
  descriptionDraft.open(group.description)
}

/** Cancel cohort editing */
function cancelCohortEdit(): void {
  editingCohort.value = null
  nameDraft.open('')
  descriptionDraft.open('')
}

function replaceStored(draft: typeof nameDraft, stored: string | null | undefined): void {
  draft.markSeen(stored ?? null)
  if (!hasConflict.value) void saveCohortEdit() // else the other field has to be decided too
}

/** Save cohort edit */
async function saveCohortEdit(): Promise<void> {
  if (!isCohortFormValid.value || editingCohort.value === null || cohortSaving.value) return

  cohortSaving.value = true
  try {
    // wrapHandler resolves an IpcResult even on failure — a raw await here
    // would let a failed rename (e.g. a UNIQUE constraint violation) fall
    // through as if it had succeeded, closing the edit form and refreshing
    // the parent as though nothing went wrong.
    const { id } = editingCohort.value
    const updates: { name?: string; description?: string | null } = {}
    const expected: ExpectedValues = {}
    // Only what the user changed: another user may have changed the other field.
    if (!nameDraft.isUntouched.value) {
      expected.name = expectedOf(nameDraft.seen.value)
      updates.name = cohortEditForm.name.trim()
    }
    if (!descriptionDraft.isUntouched.value) {
      expected.description = expectedOf(descriptionDraft.seen.value)
      updates.description = descriptionDraft.value.value
    }
    if (Object.keys(updates).length > 0) {
      await unwrapSaved(
        await api!.caseMetadata.updateCohort(id, updates, expected),
        ({ stored, changed }) =>
          stored === null
            ? 'This group was deleted meanwhile, so nothing was saved.'
            : notSaved(changed.includes('name') ? 'group name' : 'description'),
        () => emit('refresh')
      )
      shownGroups.own(withRow(id, updates))
    }
    cancelCohortEdit()
    emit('refresh')
  } catch (err) {
    const message = describeError(err)
    logService.error('Failed to update cohort group: ' + message, 'cohort')
    errorSnackbarText.value = message
    errorSnackbar.value = true
  } finally {
    cohortSaving.value = false
  }
}

/** Open delete confirmation for a cohort group */
function confirmDeleteCohort(group: OverviewCohortGroup): void {
  cohortToDelete.value = asRead(shownGroups.read(), group)
  cohortDeleteDialog.value = true
}

/** Execute cohort group deletion */
async function executeDeleteCohort(): Promise<void> {
  if (cohortToDelete.value === null) return

  cohortDeleting.value = true
  try {
    // Same discard-write hazard as saveCohortEdit: unwrap so a failed
    // delete throws instead of silently running the success branch below.
    const { id, name, description } = cohortToDelete.value
    await unwrapDeleted(
      await api!.caseMetadata.deleteCohort(id, { name: [name], description: [description] }),
      'group',
      () => emit('refresh')
    )

    // If we're editing the deleted group, close the edit form
    if (editingCohort.value?.id === cohortToDelete.value.id) {
      cancelCohortEdit()
    }

    emit('refresh')
  } catch (err) {
    const message = describeError(err)
    logService.error('Failed to delete cohort group: ' + message, 'cohort')
    errorSnackbarText.value = message
    errorSnackbar.value = true
  } finally {
    cohortDeleting.value = false
    cohortDeleteDialog.value = false
    cohortToDelete.value = null
  }
}

// Exposed for component tests to assert edit/delete failure behavior
// (does not close-and-refresh-as-success, surfaces the error) without
// reaching into Vuetify's menu/list internals. No behavior change.
defineExpose({
  editingCohort,
  cohortEditForm,
  cohortToDelete,
  cohortDeleteDialog,
  errorSnackbar,
  errorSnackbarText,
  startEditCohort,
  saveCohortEdit,
  confirmDeleteCohort,
  executeDeleteCohort
})
</script>

<style scoped>
.cursor-pointer {
  cursor: pointer;
}
</style>
