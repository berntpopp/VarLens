<script setup lang="ts">
/** Import wizard, step 1: the password of an encrypted ZIP archive. */
import { mdiEye, mdiEyeOff } from '@mdi/js'

defineProps<{ error: string; unlocking: boolean }>()
defineEmits<{ unlock: []; cancel: [] }>()
const password = defineModel<string>('password', { required: true })
const visible = defineModel<boolean>('visible', { required: true })
</script>

<template>
  <div class="mt-4">
    <v-divider class="mb-3" />
    <div class="text-body-2 font-weight-medium mb-2">ZIP is password-protected</div>
    <v-text-field
      v-model="password"
      label="Password"
      :type="visible ? 'text' : 'password'"
      variant="outlined"
      density="compact"
      :error-messages="error"
      :append-inner-icon="visible ? mdiEyeOff : mdiEye"
      @click:append-inner="visible = !visible"
      @keydown.enter="$emit('unlock')"
    />
    <div class="d-flex ga-2">
      <v-btn size="small" variant="text" @click="$emit('cancel')">Cancel</v-btn>
      <v-btn
        size="small"
        color="primary"
        variant="flat"
        :loading="unlocking"
        @click="$emit('unlock')"
      >
        Unlock
      </v-btn>
    </div>
  </div>
</template>
