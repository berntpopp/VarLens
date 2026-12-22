<template>
  <span v-if="fields.length > 0" class="text-caption text-error mr-2" role="status">
    Correct first: {{ fields.map((field) => field.label).join(', ') }}
  </span>
</template>

<script setup lang="ts">
/** Beside a disabled commit button: the number fields that hold unusable text. */
import type { InvalidNumberField } from '../../composables/useNumberForm'

defineProps<{ fields: InvalidNumberField[] }>()
</script>
