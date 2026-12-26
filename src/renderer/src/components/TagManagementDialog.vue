<template>
  <v-dialog :model-value="isOpen" max-width="700" scrollable @update:model-value="close">
    <v-card min-height="400">
      <v-card-title class="d-flex align-center">
        <v-icon :icon="mdiTagMultiple" class="mr-2" />
        Custom Tags
        <v-spacer />
        <v-btn aria-label="Close" icon variant="text" size="small" @click="close">
          <v-icon :icon="mdiClose" />
        </v-btn>
      </v-card-title>
      <v-card-text>
        <!-- Tag List -->
        <div class="mb-4">
          <div class="text-title-small mb-2">Defined Tags</div>

          <v-list v-if="tags.length > 0" density="compact">
            <v-list-item v-for="tag in tags" :key="tag.id">
              <template #prepend>
                <div class="tag-color-indicator mr-3" :style="{ backgroundColor: tag.color }" />
              </template>

              <v-list-item-title>{{ tag.name }}</v-list-item-title>

              <template #append>
                <v-btn
                  :aria-label="`Edit tag ${tag.name}`"
                  :icon="mdiPencil"
                  size="x-small"
                  variant="text"
                  @click="startEditTag(tag)"
                />
                <v-btn
                  :aria-label="`Delete tag ${tag.name}`"
                  :icon="mdiDelete"
                  size="x-small"
                  variant="text"
                  @click="confirmDeleteTag(tag)"
                />
              </template>
            </v-list-item>
          </v-list>

          <div v-else class="text-medium-emphasis text-body-medium py-4">
            No custom tags defined. Create one below.
          </div>

          <v-btn
            color="primary"
            variant="outlined"
            :prepend-icon="mdiPlus"
            class="mt-2"
            @click="startAddTag"
          >
            Add Tag
          </v-btn>
        </div>

        <!-- Edit/Add Form -->
        <v-expand-transition>
          <!-- Closed after the save: nothing typed meanwhile would be kept. -->
          <v-card v-if="editingTag !== null" variant="outlined" class="mt-4" :inert="isSaving">
            <v-card-text>
              <div class="text-title-small mb-3">
                {{ isAddMode ? 'Add Tag' : `Edit "${editingTag.name}"` }}
              </div>

              <v-text-field
                v-model="editForm.name"
                label="Tag Name"
                variant="outlined"
                density="compact"
                :error-messages="nameError"
                class="mb-3"
                maxlength="50"
                counter
              />

              <ColorSwatchPicker v-model="editForm.color" label="Color" class="mb-4" />

              <DeletedNotice v-if="isDeleted" what="tag" />
              <div class="d-flex ga-2">
                <v-btn
                  color="primary"
                  variant="flat"
                  :loading="isSaving"
                  :disabled="!isFormValid || isDeleted"
                  @click="saveEdit"
                >
                  Save
                </v-btn>
                <v-btn variant="outlined" @click="cancelEdit">Cancel</v-btn>
              </div>
            </v-card-text>
          </v-card>
        </v-expand-transition>
      </v-card-text>

      <v-divider />

      <v-card-actions>
        <v-spacer />
        <v-btn color="primary" variant="flat" @click="close">Close</v-btn>
      </v-card-actions>
    </v-card>

    <!-- Delete Confirmation Dialog -->
    <v-dialog v-model="deleteDialog" max-width="400">
      <v-card>
        <v-card-title>Delete Tag?</v-card-title>
        <v-card-text>
          <p v-if="tagToDelete">
            Are you sure you want to delete the tag "{{ tagToDelete.name }}"?
          </p>
          <p v-if="deleteUsageCount > 0" class="text-warning mt-2">
            <v-icon :icon="mdiAlert" size="small" class="mr-1" />
            This tag is currently assigned to {{ deleteUsageCount }}
            {{ deleteUsageCount === 1 ? 'variant' : 'variants' }}. Deleting it will remove the tag
            from all variants.
          </p>
          <p class="text-medium-emphasis mt-2">This action cannot be undone.</p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="deleteDialog = false">Cancel</v-btn>
          <v-btn color="error" variant="flat" :loading="isDeleting" @click="executeDelete">
            Delete
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { NotSentError } from '../composables/annotation-messages'
import { entriesOnStored, useTags, TAG_COLORS } from '../composables/useTags'
import { asRead, notEmpty, useReadValue, withRow } from '../composables/read-values'
import DeletedNotice from './DeletedNotice.vue'
import ColorSwatchPicker from './ColorSwatchPicker.vue'
import type { Tag } from '../../../shared/types/database-entities'
import { mdiAlert, mdiClose, mdiDelete, mdiPencil, mdiPlus, mdiTagMultiple } from '@mdi/js'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { useDialogClose } from '../composables/useDialogClose'
import { useSaveErrorSnack } from '../composables/useSaveErrorSnack'

const { loadTags, getTags, createTag, updateTag, deleteTag, getTagUsageCount } = useTags()
const reportSaveError = useSaveErrorSnack('tags')

const shownTags = useReadValue(() => notEmpty(getTags()))
const isOpen = ref(false)

// Tag list computed from composable
const tags = computed(() => getTags())

// Edit state
const editingTag = ref<Tag | null>(null)
const isAddMode = ref(false)
/** By somebody else, while it is edited here. */
const isDeleted = computed(
  () =>
    editingTag.value !== null &&
    !isAddMode.value &&
    !tags.value.some((tag) => tag.id === editingTag.value?.id)
)
const editForm = ref({
  name: '',
  color: TAG_COLORS[0]
})
const isSaving = ref(false)
const mayClose = useDialogClose({
  isSaving: () => isSaving.value,
  isDirty: () =>
    editingTag.value !== null &&
    (editForm.value.name !== (editingTag.value.name ?? '') ||
      editForm.value.color !== (editingTag.value.color ?? TAG_COLORS[0]))
})
const close = (): void => {
  if (mayClose()) isOpen.value = false
}

// Delete confirmation
const deleteDialog = ref(false)
const tagToDelete = ref<Tag | null>(null)
const deleteUsageCount = ref(0)
const isDeleting = ref(false)

// Validation
const nameError = computed(() => {
  if (editingTag.value !== null && editForm.value.name.trim() === '') {
    return 'Tag name is required'
  }
  // Check for duplicate names (excluding current tag if editing)
  const trimmedName = editForm.value.name.trim().toLowerCase()
  const duplicate = tags.value.find(
    (t) =>
      t.name.toLowerCase() === trimmedName && (!editingTag.value || t.id !== editingTag.value.id)
  )
  if (duplicate) {
    return 'A tag with this name already exists'
  }
  return ''
})

const isFormValid = computed(() => {
  return editForm.value.name.trim() !== '' && editForm.value.color !== '' && nameError.value === ''
})

const startEditTag = (tag: Tag): void => {
  editingTag.value = tag
  isAddMode.value = false
  editForm.value = {
    name: tag.name,
    color: tag.color
  }
}

const startAddTag = (): void => {
  editingTag.value = {} as Tag
  isAddMode.value = true
  editForm.value = {
    name: '',
    color: TAG_COLORS[0]
  }
}

const cancelEdit = (): void => {
  editingTag.value = null
  isAddMode.value = false
}

/** The list shows what somebody else stored: the next save may replace it. What was entered stays. */
const startFromStored = (): void => {
  const shown = editingTag.value
  const stored = tags.value.find((tag) => tag.id === shown?.id)
  if (shown === null || stored === undefined) return // it was deleted, which the form says
  editForm.value = entriesOnStored(editForm.value, shown, stored)
  editingTag.value = stored
}

const saveEdit = async (): Promise<void> => {
  if (!isFormValid.value || editingTag.value === null || isSaving.value) return

  isSaving.value = true
  try {
    if (isAddMode.value) {
      await createTag(editForm.value.name.trim(), editForm.value.color)
    } else {
      const saved = { name: editForm.value.name.trim(), color: editForm.value.color }
      await updateTag(editingTag.value, saved)
      shownTags.own(withRow(editingTag.value.id, saved))
    }
    cancelEdit()
  } catch (error) {
    if (error instanceof NotSentError) startFromStored()
    reportSaveError('save the tag', error)
  } finally {
    isSaving.value = false
  }
}

const confirmDeleteTag = async (tag: Tag): Promise<void> => {
  tagToDelete.value = asRead(shownTags.read(), tag)
  // Fetch usage count for the confirmation message
  try {
    deleteUsageCount.value = await getTagUsageCount(tag.id)
  } catch (e) {
    logService.warn('Failed to get tag usage count: ' + formatError(e), 'tags')
    deleteUsageCount.value = 0
  }
  deleteDialog.value = true
}

const executeDelete = async (): Promise<void> => {
  if (tagToDelete.value === null) return

  isDeleting.value = true
  try {
    await deleteTag(tagToDelete.value)
    // If we were editing this tag, close the edit form
    if (editingTag.value?.id === tagToDelete.value.id) {
      cancelEdit()
    }
  } catch (error) {
    reportSaveError(`delete the tag "${tagToDelete.value.name}"`, error)
  } finally {
    isDeleting.value = false
    deleteDialog.value = false
    tagToDelete.value = null
  }
}

// Load tags when dialog opens
watch(isOpen, async (open) => {
  if (open) {
    await loadTags()
    cancelEdit()
  }
})

const show = (): void => {
  isOpen.value = true
}

defineExpose({ show })
</script>

<style scoped>
.tag-color-indicator {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  flex-shrink: 0;
}
</style>
