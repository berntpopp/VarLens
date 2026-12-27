<template>
  <CommentConflictNotice
    v-for="{ field, stored } in conflicts.filter((conflict) => fields.includes(conflict.field))"
    :key="field"
    :what="DATA_INFO_LABELS[field]"
    :stored="stored"
    @replace="emit('replace', field)"
    @keep="emit('keep', field)"
  />
</template>

<script setup lang="ts">
import { DATA_INFO_LABELS, type DataInfoField } from '../../composables/useDataInfoForm'
import CommentConflictNotice from '../CommentConflictNotice.vue'

/** The fields of one section whose stored value changed while they were edited. */
defineProps<{
  conflicts: Array<{ field: DataInfoField; stored: string | null }>
  fields: DataInfoField[]
}>()
const emit = defineEmits<{ replace: [field: DataInfoField]; keep: [field: DataInfoField] }>()
</script>
