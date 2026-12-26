<template>
  <FilterDrawerPanel
    value="annotations"
    :icon="mdiStarCircle"
    label="Annotations"
    :summary="summary"
  >
    <div class="d-flex ga-2 mb-3">
      <v-btn
        :color="filters.starredOnly ? 'amber-darken-2' : undefined"
        :variant="filters.starredOnly ? 'flat' : 'outlined'"
        size="small"
        rounded="pill"
        :aria-pressed="filters.starredOnly"
        @click="filters.starredOnly = !filters.starredOnly"
      >
        <v-icon size="small" start :icon="mdiStar" />
        Starred
      </v-btn>
      <v-btn
        :color="filters.hasCommentOnly ? 'primary' : undefined"
        :variant="filters.hasCommentOnly ? 'flat' : 'outlined'"
        size="small"
        rounded="pill"
        :aria-pressed="filters.hasCommentOnly"
        @click="filters.hasCommentOnly = !filters.hasCommentOnly"
      >
        <v-icon size="small" start :icon="mdiCommentText" />
        Commented
      </v-btn>
    </div>
    <slot />
    <div class="text-body-small text-medium-emphasis mb-1">ACMG Classification</div>
    <div class="d-flex ga-1 flex-wrap">
      <v-chip
        v-for="cls in acmgOptions"
        :key="cls.value"
        :color="filters.acmgClassifications.includes(cls.value) ? cls.color : undefined"
        :variant="filters.acmgClassifications.includes(cls.value) ? 'flat' : 'outlined'"
        size="small"
        label
        role="button"
        :aria-pressed="filters.acmgClassifications.includes(cls.value)"
        @click="toggleAcmg(cls.value)"
      >
        {{ cls.label }}
      </v-chip>
    </div>
  </FilterDrawerPanel>
</template>

<script setup lang="ts">
/** Starred, commented and ACMG filters of the case and the cohort drawer. */
import { computed } from 'vue'
import { mdiCommentText, mdiStar, mdiStarCircle } from '@mdi/js'
import FilterDrawerPanel from './FilterDrawerPanel.vue'
import { useFilterDrawerBase } from './drawerState'

defineProps<{
  /** ACMG classes with the label length that suits the drawer */
  acmgOptions: readonly { value: string; label: string; color: string }[]
}>()

const { filters } = useFilterDrawerBase()

const summary = computed(() => {
  const parts: string[] = []
  if (filters.value.starredOnly) parts.push('Starred')
  if (filters.value.hasCommentOnly) parts.push('Comments')
  if (filters.value.unreviewedHotOnly === true) parts.push('Unreviewed hot')
  if (filters.value.acmgClassifications.length > 0) {
    parts.push(`ACMG: ${filters.value.acmgClassifications.length}`)
  }
  return parts.join(', ')
})

function toggleAcmg(value: string): void {
  const current = filters.value.acmgClassifications
  filters.value.acmgClassifications = current.includes(value)
    ? current.filter((v) => v !== value)
    : [...current, value]
}
</script>
