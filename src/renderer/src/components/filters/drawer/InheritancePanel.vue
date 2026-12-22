<template>
  <FilterDrawerPanel value="inheritance" :icon="mdiDna" label="Inheritance" :summary="summary">
    <v-select
      v-model="filters.analysisGroupId"
      :items="groupOptions"
      :loading="groupsLoading"
      label="Family / Analysis Group"
      density="compact"
      variant="outlined"
      clearable
      hide-details
      class="mb-3"
      no-data-text="No families defined yet"
      @click:clear="filters.analysisGroupId = null"
    >
      <template #append>
        <AnalysisGroupsDialog
          @deleted="(id) => id === filters.analysisGroupId && (filters.analysisGroupId = null)"
        />
      </template>
    </v-select>
    <div class="text-caption text-medium-emphasis mb-1">Genotype (always available)</div>
    <div class="d-flex ga-1 flex-wrap mb-3">
      <v-chip
        v-for="meta in soloModes"
        :key="meta.mode"
        :color="filters.inheritanceModes.includes(meta.mode) ? meta.color : undefined"
        :variant="filters.inheritanceModes.includes(meta.mode) ? 'flat' : 'outlined'"
        size="small"
        @click="toggleInheritanceMode(meta.mode)"
      >
        {{ meta.abbr }}
        <v-tooltip v-bind="HELP_TOOLTIP">{{ meta.help }}</v-tooltip>
      </v-chip>
    </div>
    <div class="text-caption text-medium-emphasis mb-1">Segregation (requires family)</div>
    <div class="d-flex ga-1 flex-wrap mb-3">
      <v-chip
        v-for="meta in trioModes"
        :key="meta.mode"
        :disabled="isModeDisabled(meta.mode)"
        :color="filters.inheritanceModes.includes(meta.mode) ? meta.color : undefined"
        :variant="filters.inheritanceModes.includes(meta.mode) ? 'flat' : 'outlined'"
        size="small"
        @click="toggleInheritanceMode(meta.mode)"
      >
        {{ meta.abbr }}
        <v-tooltip v-bind="HELP_TOOLTIP">
          {{
            filters.analysisGroupId !== null
              ? meta.help
              : meta.label + ' — assign a family to enable'
          }}
        </v-tooltip>
      </v-chip>
    </div>
    <v-alert
      v-if="missingParents.length > 0"
      type="info"
      variant="tonal"
      density="compact"
      class="text-body-small mb-3"
      data-testid="de-novo-unavailable"
    >
      De novo (DN) needs both parents and matches no variants here: this family has no
      {{ missingParents.join(' and no ') }}.
    </v-alert>
    <div v-if="filters.inheritanceModes.includes('de_novo')" class="de-novo-quality-grid mb-2">
      <v-text-field
        v-model.number="filters.deNovoMinGq"
        label="Min GQ"
        placeholder="20"
        type="number"
        min="0"
        step="1"
        density="compact"
        variant="outlined"
        hide-details
        clearable
      />
      <v-text-field
        v-model.number="filters.deNovoMinDp"
        label="Min DP"
        placeholder="10"
        type="number"
        min="0"
        step="1"
        density="compact"
        variant="outlined"
        hide-details
        clearable
      />
      <v-text-field
        v-model.number="filters.deNovoMinAb"
        label="Min Proband AB"
        placeholder="0.20"
        type="number"
        min="0"
        max="1"
        step="0.01"
        density="compact"
        variant="outlined"
        hide-details
        clearable
      />
      <v-text-field
        v-model.number="filters.deNovoMaxParentAb"
        label="Max Parent AB"
        placeholder="0.02"
        type="number"
        min="0"
        max="1"
        step="0.01"
        density="compact"
        variant="outlined"
        hide-details
        clearable
      />
    </div>
    <v-switch
      v-if="filters.inheritanceModes.some((m: string) => m.includes('compound'))"
      v-model="filters.considerPhasing"
      label="Consider phased variants"
      density="compact"
      color="primary"
      hint="Labels pairs cis/trans from VCF FORMAT PS (case view only)"
      persistent-hint
      class="mt-1 mb-2"
    />
  </FilterDrawerPanel>
</template>

<script setup lang="ts">
/** Genotype and segregation filters. Case view only: the cohort query has none. */
import { computed, onMounted, ref, watch } from 'vue'
import { mdiDna } from '@mdi/js'
import AnalysisGroupsDialog from '../../analysis-groups/AnalysisGroupsDialog.vue'
import FilterDrawerPanel from './FilterDrawerPanel.vue'
import {
  INHERITANCE_MODE_META,
  SOLO_MODES,
  TRIO_MODES
} from '../../../../../shared/types/inheritance'
import { unwrapIpcResult } from '../../../../../shared/types/errors'
import { useAnalysisGroups } from '../../../composables/useAnalysisGroups'
import { useApiService } from '../../../composables/useApiService'
import { logService } from '../../../services/LogService'
import { formatError } from '../../../utils/ipc-result'
import { useFilterDrawerBase } from './drawerState'

const { filters } = useFilterDrawerBase()

// Analysis groups composable for family selector
const { groups, loadGroups, groupOptions, loading: groupsLoading } = useAnalysisGroups()
const { api } = useApiService()

onMounted(() => {
  loadGroups()
})

/** Parents the selected family lacks; empty while that is not known. */
const missingParents = ref<string[]>([])
let latestLookup = 0
watch(
  // The list is replaced after a family was edited.
  [() => filters.value.analysisGroupId, groups],
  async ([groupId]) => {
    const lookup = ++latestLookup
    let missing: string[] = []
    if (groupId !== null && api !== undefined) {
      try {
        const members = unwrapIpcResult(await api.analysisGroups.get(groupId))?.members
        if (members !== undefined) {
          missing = ['father', 'mother'].filter((role) => !members.some((m) => m.role === role))
        }
      } catch (error) {
        logService.error('Could not read the family: ' + formatError(error), 'filters')
      }
    }
    if (lookup === latestLookup) missingParents.value = missing
  },
  { immediate: true }
)

/** De novo without both parents matches nothing; one already selected can still be removed. */
const isModeDisabled = (mode: string): boolean =>
  filters.value.analysisGroupId === null ||
  (mode === 'de_novo' &&
    missingParents.value.length > 0 &&
    !filters.value.inheritanceModes.includes(mode))

const HELP_TOOLTIP = { activator: 'parent', location: 'top', maxWidth: 360 } as const
const soloModes = SOLO_MODES.map((m) => INHERITANCE_MODE_META[m])
const trioModes = TRIO_MODES.map((m) => INHERITANCE_MODE_META[m])

function toggleInheritanceMode(mode: string): void {
  const idx = filters.value.inheritanceModes.indexOf(mode)
  if (idx >= 0) {
    filters.value.inheritanceModes.splice(idx, 1)
  } else {
    filters.value.inheritanceModes.push(mode)
  }
}

const summary = computed(() =>
  filters.value.inheritanceModes
    .map((m) => INHERITANCE_MODE_META[m as keyof typeof INHERITANCE_MODE_META]?.abbr ?? m)
    .join(', ')
)
</script>

<style scoped>
.de-novo-quality-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
</style>
