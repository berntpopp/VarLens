<template>
  <v-alert
    v-take-lost-focus
    type="warning"
    variant="tonal"
    density="compact"
    class="text-body-small my-2"
    data-testid="deleted-notice"
  >
    {{ deletedMeanwhile(what) }} {{ wayOut }}
  </v-alert>
</template>

<script setup lang="ts">
/** Somebody else deleted what is being edited here. Switch Save off with it. */
import { vTakeLostFocus } from '../composables/lost-focus'
import { deletedMeanwhile } from '../composables/refused-saves'

withDefaults(defineProps<{ what: string; wayOut?: string }>(), {
  wayOut: 'What you entered stays here until you close the form, so that you can copy it.'
})
</script>
