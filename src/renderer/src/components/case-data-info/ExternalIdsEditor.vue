<template>
  <div class="text-subtitle-2 text-medium-emphasis mb-2">
    <v-icon size="small" class="mr-1" :icon="mdiIdentifier" />
    External IDs
  </div>
  <v-table v-if="externalIds.length > 0" density="compact" class="mb-2">
    <tbody>
      <tr v-for="extId in externalIds" :key="extId.id_type">
        <td style="width: 40%">
          <span class="text-body-2 font-weight-medium">{{ extId.id_type }}</span>
        </td>
        <td>
          <span class="text-body-2">{{ extId.id_value }}</span>
        </td>
        <td style="width: 40px">
          <v-btn
            :aria-label="`Delete ${extId.id_type}`"
            :icon="mdiDeleteOutline"
            size="x-small"
            variant="text"
            color="error"
            @click="$emit('delete', extId.id_type)"
          />
        </td>
      </tr>
    </tbody>
  </v-table>
  <div v-else class="text-body-2 text-medium-emphasis mb-2">No external IDs added yet</div>
  <CommentConflictNotice
    v-if="isConflict"
    what="ID of this type"
    :stored="stored"
    @replace="replaceStored"
    @keep="clearInput"
  />
  <!-- Emptied after the save: nothing typed meanwhile would be kept. -->
  <v-row dense class="mb-4" :inert="adding">
    <v-col cols="5">
      <v-combobox
        v-model="newIdType"
        label="ID type"
        :items="idTypeSuggestions"
        density="compact"
        variant="outlined"
        hide-details
        placeholder="Type or select..."
      />
    </v-col>
    <v-col cols="5">
      <v-text-field
        v-model="newIdValue"
        label="Value"
        density="compact"
        variant="outlined"
        hide-details
        placeholder="e.g. S-12345"
        @keydown.enter="handleAdd"
      />
    </v-col>
    <v-col cols="2" class="d-flex align-center">
      <v-btn
        color="primary"
        size="small"
        :disabled="!newIdType || !newIdValue || isConflict"
        :loading="adding"
        @click="handleAdd"
      >
        Add
      </v-btn>
    </v-col>
  </v-row>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useCommentDraft, type SeenComments } from '../../composables/useCommentDraft'
import { useOpenForm } from '../../composables/useDialogClose'
import CommentConflictNotice from '../CommentConflictNotice.vue'
import { mdiDeleteOutline, mdiIdentifier } from '@mdi/js'

interface ExternalId {
  id_type: string
  id_value: string
}

const props = defineProps<{
  externalIds: ExternalId[]
  idTypeSuggestions: string[]
  /**
   * Stores the ID in place of a `seen` one (null: none of this type); false
   * when that failed, so the input is kept.
   */
  add: (idType: string, idValue: string, seen: SeenComments) => Promise<boolean>
}>()

defineEmits<{
  delete: [idType: string]
}>()

const newIdType = ref('')
const trimmedType = computed(() =>
  typeof newIdType.value === 'string' ? newIdType.value.trim() : ''
)
const stored = computed(
  () => props.externalIds.find((item) => item.id_type === trimmedType.value)?.id_value ?? null
)
const { text: newIdValue, seen, isConflict, open, markSeen } = useCommentDraft(() => stored.value)
// The user sees which ID of this type is stored when choosing the type.
watch(trimmedType, () => {
  const typed = newIdValue.value
  open()
  newIdValue.value = typed
})

const adding = ref(false)
useOpenForm({
  isSaving: () => adding.value,
  isDirty: () => trimmedType.value !== '' || newIdValue.value.trim() !== ''
})

async function handleAdd(): Promise<void> {
  const type = trimmedType.value
  const value = newIdValue.value.trim()
  if (type === '' || value === '' || adding.value) return

  adding.value = true
  const added = await props.add(type, value, seen.value)
  adding.value = false
  if (added) clearInput()
}

function clearInput(): void {
  newIdType.value = ''
  newIdValue.value = ''
}

function replaceStored(): void {
  markSeen(stored.value)
  void handleAdd()
}
</script>
