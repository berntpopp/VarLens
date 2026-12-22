<template>
  <div class="filter-section-header text-overline text-medium-emphasis px-3 pt-3 pb-1">
    <v-divider v-if="divider" class="mb-2" />
    <slot />
  </div>
</template>

<script setup lang="ts">
defineProps<{
  /** A line above the title, for every section but the first */
  divider?: boolean
}>()
</script>

<style scoped>
/* Colour comes from text-medium-emphasis (the theme's 0.7): a 0.6 override
   fell to 4.39:1 on the drawer surface (axe color-contrast). */
.filter-section-header {
  font-size: 0.625rem;
  letter-spacing: 0.1em;
}
</style>
