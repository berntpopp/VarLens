<template>
  <DeletedNotice v-if="record.isDeleted.value" :what="what" :way-out="wayOut" />
  <CommentConflictNotice
    v-else-if="record.conflict.value !== null"
    :what="what"
    :stored="record.conflict.value"
    @replace="emit('replace')"
    @keep="record.keepStored()"
  />
</template>

<script setup lang="ts">
/** What somebody else did meanwhile to the record that a form edits (`useRecordDraft`). */
import type { ComputedRef } from 'vue'
import CommentConflictNotice from './CommentConflictNotice.vue'
import DeletedNotice from './DeletedNotice.vue'

defineProps<{
  what: string
  record: {
    isDeleted: ComputedRef<boolean>
    conflict: ComputedRef<string | null>
    keepStored: () => void
  }
  /** What the user can do once the record was deleted. */
  wayOut?: string
}>()
const emit = defineEmits<{ replace: [] }>()
</script>
