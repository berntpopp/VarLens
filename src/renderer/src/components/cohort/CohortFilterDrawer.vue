<template>
  <FilterDrawerShell
    :open="open"
    :active-filter-count="activeFilterCount"
    :expanded-panels="expandedPanels"
    :all-panel-values="allPanelValues"
    @update:open="emit('update:open', $event)"
    @update:expanded-panels="expandedPanels = $event"
    @clear-all="clearAllFilters"
  >
    <v-expansion-panels v-model="expandedPanels" multiple variant="accordion">
      <!-- === VARIANT PROPERTIES === -->
      <div class="filter-section-header text-overline text-medium-emphasis px-3 pt-3 pb-1">
        Variant Properties
      </div>

      <!-- Search (ALWAYS first) -->
      <v-expansion-panel value="search">
        <FilterPanelTitle
          :icon="mdiMagnify"
          label="Search"
          :active="isFilterGroupActive('search')"
          :value-summary="searchSummary"
        />
        <v-expansion-panel-text>
          <DslSearchBar
            v-if="hasDsl"
            :raw-input="dslInput!"
            :suggestions="dslSuggestions ?? []"
            :is-dsl-mode="isDslMode ?? false"
            :errors="dslErrors ?? []"
            :not-applied="isDraftPending ?? false"
            @update:raw-input="dslInput = $event"
            @apply="onDslApply?.()"
            @clear="onDslClear?.()"
            @select-suggestion="onDslSuggestionSelect?.($event)"
          />
          <v-text-field
            v-else
            v-model="searchTerm"
            density="compact"
            variant="outlined"
            hide-details
            clearable
            placeholder="Gene, position, HGVS..."
            :prepend-inner-icon="mdiMagnify"
          />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- Preset chips (below Search, above remaining filters) -->
      <div
        v-if="onPresetManage || (visiblePresets && visiblePresets.length > 0)"
        class="preset-drawer-section px-3 pt-2 pb-1"
      >
        <div class="d-flex align-center mb-1">
          <v-icon size="x-small" class="mr-1 text-medium-emphasis" :icon="mdiBookmarkMultiple" />
          <span class="text-overline text-medium-emphasis">Presets</span>
          <v-spacer />
          <v-btn
            v-if="hasActiveFiltersForSave"
            size="x-small"
            variant="text"
            color="primary"
            density="compact"
            @click="onPresetSave?.()"
          >
            Save
          </v-btn>
          <IconButton label="Manage presets" :icon="mdiCogOutline" @click="onPresetManage?.()" />
        </div>
        <div v-if="visiblePresets && visiblePresets.length > 0" class="d-flex ga-1 flex-wrap pb-1">
          <v-chip
            v-for="preset in visiblePresets"
            :key="preset.id"
            :color="isPresetActive?.(preset.id) ? 'primary' : undefined"
            :variant="isPresetActive?.(preset.id) ? 'flat' : 'outlined'"
            size="small"
            label
            @click="onPresetToggle?.(preset.id)"
          >
            {{ preset.name }}
            <v-tooltip activator="parent" location="bottom">
              {{ preset.description || 'No description' }}
            </v-tooltip>
          </v-chip>
        </div>
        <v-divider class="mt-1" />
      </div>

      <!-- Gene -->
      <v-expansion-panel value="gene">
        <FilterPanelTitle
          :icon="mdiDna"
          label="Gene"
          :active="isFilterGroupActive('gene')"
          :value-summary="geneSummary"
        />
        <v-expansion-panel-text>
          <v-autocomplete
            v-model="filters.geneSymbol"
            :items="geneSymbolSuggestions"
            :loading="loadingGeneSuggestions"
            density="compact"
            variant="outlined"
            hide-details
            clearable
            placeholder="Search gene symbol (e.g. BRCA1)"
            aria-label="Filter by gene symbol"
            :prepend-inner-icon="mdiMagnify"
            @update:search="debouncedGeneSearch"
          />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- Gene Panels -->
      <v-expansion-panel value="panels">
        <FilterPanelTitle
          :icon="mdiPlaylistEdit"
          label="Gene Panels"
          :active="isFilterGroupActive('panels')"
          :value-summary="panelsSummary"
        />
        <v-expansion-panel-text>
          <PanelFilterSection
            :active-panel-ids="filters.activePanelIds"
            :panel-padding-bp="filters.panelPaddingBp"
            :refresh-key="panelRevision"
            @update:active-panel-ids="filters.activePanelIds = $event"
            @update:panel-padding-bp="filters.panelPaddingBp = $event"
            @open-manager="panelManagerOpen = true"
          />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- Impact -->
      <v-expansion-panel value="impact">
        <FilterPanelTitle
          :icon="mdiFlash"
          label="Impact"
          :active="isFilterGroupActive('impact')"
          :value-summary="impactSummary"
        />
        <v-expansion-panel-text>
          <div class="d-flex ga-1 flex-wrap mb-2">
            <v-chip
              v-for="preset in IMPACT_PRESETS"
              :key="preset.value"
              :color="selectedImpactPresets.includes(preset.value) ? preset.color : undefined"
              :variant="selectedImpactPresets.includes(preset.value) ? 'flat' : 'outlined'"
              size="small"
              label
              @click="toggleImpactPreset(preset.value)"
            >
              {{ preset.label }}
            </v-chip>
          </div>
          <v-select
            v-model="filters.consequences"
            :items="impactOptions"
            multiple
            chips
            closable-chips
            density="compact"
            variant="outlined"
            hide-details
            clearable
            placeholder="Specific consequences..."
          />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- Consequence (Function) -->
      <v-expansion-panel value="function">
        <FilterPanelTitle
          :icon="mdiFunction"
          label="Consequence"
          :active="isFilterGroupActive('function')"
          :value-summary="funcSummary"
        />
        <v-expansion-panel-text>
          <GroupedMultiSelect
            v-model="filters.funcs"
            :config="consequenceGroups"
            :available-values="offeredConsequenceTerms(columnMeta)"
            label="Consequence"
            placeholder="Select..."
            :icon="mdiFunction"
          />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- ClinVar -->
      <v-expansion-panel value="clinvar">
        <FilterPanelTitle
          :icon="mdiHospitalBox"
          label="ClinVar"
          :active="isFilterGroupActive('clinvar')"
          :value-summary="clinvarSummary"
        />
        <v-expansion-panel-text>
          <GroupedMultiSelect
            v-model="filters.clinvars"
            :config="clinvarGroups"
            :available-values="offeredClinvarValues(columnMeta)"
            label="ClinVar"
            placeholder="Select..."
            :icon="mdiHospitalBox"
          />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- === ANNOTATIONS === -->
      <div class="filter-section-header text-overline text-medium-emphasis px-3 pt-3 pb-1">
        <v-divider class="mb-2" />
        Annotations
      </div>

      <!-- Annotations (starred, comments, ACMG) -->
      <v-expansion-panel value="annotations">
        <FilterPanelTitle
          :icon="mdiStarCircle"
          label="Annotations"
          :active="isFilterGroupActive('annotations')"
          :value-summary="annotationsSummary"
        />
        <v-expansion-panel-text>
          <div class="d-flex ga-2 mb-3">
            <v-btn
              :color="filters.starredOnly ? 'amber-darken-2' : undefined"
              :variant="filters.starredOnly ? 'flat' : 'outlined'"
              size="small"
              rounded="pill"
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
              @click="filters.hasCommentOnly = !filters.hasCommentOnly"
            >
              <v-icon size="small" start :icon="mdiCommentText" />
              Commented
            </v-btn>
          </div>
          <div class="text-body-small text-medium-emphasis mb-1">ACMG Classification</div>
          <div class="d-flex ga-1 flex-wrap">
            <v-chip
              v-for="cls in acmgFilterOptions"
              :key="cls.value"
              :color="filters.acmgClassifications.includes(cls.value) ? cls.color : undefined"
              :variant="filters.acmgClassifications.includes(cls.value) ? 'flat' : 'outlined'"
              size="small"
              label
              @click="toggleAcmgClassification(cls.value)"
            >
              {{ cls.label }}
            </v-chip>
          </div>
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- === POPULATION & SCORES === -->
      <div class="filter-section-header text-overline text-medium-emphasis px-3 pt-3 pb-1">
        <v-divider class="mb-2" />
        Population &amp; Scores
      </div>

      <!-- Cohort carrier frequency -->
      <v-expansion-panel value="internal-frequency">
        <FilterPanelTitle
          :icon="mdiDatabase"
          :label="CARRIER_FREQUENCY_COPY.panel"
          :active="isFilterGroupActive('internal-frequency')"
          :value-summary="internalFrequencySummary"
        />
        <v-expansion-panel-text>
          <CarrierFrequencyField v-model="filters.maxInternalAf" />
          <MaxCarriersField v-model="filters.maxCarriers" scope="cohort" />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- gnomAD AF -->
      <v-expansion-panel value="frequency">
        <FilterPanelTitle
          :icon="mdiEarth"
          label="gnomAD AF"
          :active="isFilterGroupActive('frequency')"
          :value-summary="frequencySummary"
        />
        <v-expansion-panel-text>
          <GnomadAfField v-model="filters.maxGnomadAf" />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- CADD -->
      <v-expansion-panel value="cadd">
        <FilterPanelTitle
          :icon="mdiAlertCircle"
          label="CADD"
          :active="isFilterGroupActive('cadd')"
          :value-summary="caddSummary"
        />
        <v-expansion-panel-text>
          <CaddField v-model="filters.minCadd" />
        </v-expansion-panel-text>
      </v-expansion-panel>

      <!-- === EXTENSION COLUMNS (SV/CNV/STR) === -->
      <div class="filter-section-header text-overline text-medium-emphasis px-3 pt-3 pb-1">
        <v-divider class="mb-2" />
        Structural Variants
      </div>

      <!-- Extension column filters (SV / CNV / STR) — scoped to full cohort -->
      <v-expansion-panel value="extension-columns">
        <FilterPanelTitle
          :icon="mdiDna"
          label="Structural Variants"
          :active="extensionColumnsActive"
          :value-summary="extensionColumnsSummary"
        />
        <v-expansion-panel-text>
          <FilterTypeNarrowingChip
            :column-filters="columnFilters"
            @clear-filter="onClearTypeFilter"
          />
          <ExtensionColumnFilters
            v-if="cohortCaseIds.length > 0"
            :scope="columnFilterScope"
            :model-value="columnFilters"
            @update:model-value="onColumnFiltersUpdate"
          />
          <div v-else class="text-caption text-medium-emphasis py-2">Loading cohort cases...</div>
        </v-expansion-panel-text>
      </v-expansion-panel>
    </v-expansion-panels>

    <PanelManagerDialog v-model="panelManagerOpen" @panels-changed="bumpPanelRevision" />
  </FilterDrawerShell>
</template>

<script setup lang="ts">
import { inject, ref, computed } from 'vue'
import IconButton from '../common/IconButton.vue'
import FilterDrawerShell from '../filters/FilterDrawerShell.vue'
import FilterPanelTitle from '../filters/FilterPanelTitle.vue'
import MaxCarriersField from '../filters/MaxCarriersField.vue'
import DslSearchBar from '../DslSearchBar.vue'
import GroupedMultiSelect from '../GroupedMultiSelect.vue'
import PanelManagerDialog from '../panels/PanelManagerDialog.vue'
import PanelFilterSection from '../panels/PanelFilterSection.vue'
import ExtensionColumnFilters from '../filters/ExtensionColumnFilters.vue'
import FilterTypeNarrowingChip from '../filters/FilterTypeNarrowingChip.vue'
import { consequenceGroups, clinvarGroups } from '../../config/filterGroups'
import {
  ACMG_FILTER_OPTIONS,
  IMPACT_PRESETS,
  summarizeCadd,
  summarizeGnomadAf,
  summarizeInternalFilters
} from '../../utils/filters'
import { offeredClinvarValues, offeredConsequenceTerms } from '../../utils/filters/offeredValues'
import { CARRIER_FREQUENCY_COPY } from '../../config/uiCopyConfig'
import CaddField from '../filters/CaddField.vue'
import CarrierFrequencyField from '../filters/CarrierFrequencyField.vue'
import GnomadAfField from '../filters/GnomadAfField.vue'
import { useDebounce } from '../../composables/useDebounce'
import { bumpPanelRevision, panelRevision } from '../../composables/usePanelRevision'
import type { CohortFilterDrawerState } from './cohortFilterDrawerTypes'
import {
  mdiAlertCircle,
  mdiBookmarkMultiple,
  mdiCogOutline,
  mdiCommentText,
  mdiDatabase,
  mdiDna,
  mdiEarth,
  mdiFlash,
  mdiFunction,
  mdiHospitalBox,
  mdiMagnify,
  mdiPlaylistEdit,
  mdiStar,
  mdiStarCircle
} from '@mdi/js'

defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
}>()

// Panel state
const allPanelValues = [
  'search',
  'gene',
  'panels',
  'impact',
  'function',
  'clinvar',
  'annotations',
  'internal-frequency',
  'frequency',
  'cadd',
  'extension-columns'
]
const expandedPanels = ref<string[]>(['search', 'impact', 'frequency'])

// Gene panel manager dialog state
const panelManagerOpen = ref(false)

// Inject shared filter state from CohortFilterBar
const state = inject<CohortFilterDrawerState>('cohortFilterDrawerState')

if (!state) {
  throw new Error(
    'CohortFilterDrawer must be rendered inside CohortFilterBar (missing cohortFilterDrawerState)'
  )
}

// Destructure for template convenience
const {
  filters,
  searchTerm,
  geneSymbolSuggestions,
  loadingGeneSuggestions,
  selectedImpactPresets,
  activeFilterCount,
  isFilterGroupActive,
  clearAllFilters,
  searchGeneSymbols,
  columnMeta,
  visiblePresets,
  isPresetActive,
  onPresetToggle,
  onPresetSave,
  onPresetManage,
  hasActiveFiltersForSave,
  dslInput,
  dslSuggestions,
  isDslMode,
  dslErrors,
  isDraftPending,
  onDslApply,
  onDslClear,
  onDslSuggestionSelect,
  columnFilters,
  cohortCaseIds,
  onColumnFiltersUpdate,
  onClearTypeFilter
} = state

// Do NOT use `v-if="dslInput"` directly — Vue unwraps Ref<string> to '' (falsy).
const hasDsl = dslInput !== undefined
const { debouncedFn: debouncedGeneSearch } = useDebounce((q: string) => {
  void searchGeneSymbols(q)
}, 200)

const columnFilterScope = computed(() => ({ caseIds: cohortCaseIds.value }))
const extensionColumnsActive = computed(() => Object.keys(columnFilters.value).length > 0)
const extensionColumnsSummary = computed(() => {
  const count = Object.keys(columnFilters.value).length
  return count > 0 ? `${count} filter${count === 1 ? '' : 's'}` : ''
})
const searchSummary = computed(() => searchTerm.value || '')
const geneSummary = computed(() => filters.value.geneSymbol || '')

const impactSummary = computed(() => {
  if (selectedImpactPresets.value.length > 0) {
    return selectedImpactPresets.value.join(', ')
  }
  if (filters.value.consequences.length > 0) {
    return `${filters.value.consequences.length} selected`
  }
  return ''
})

/** The IMPACT levels in this database, as in the case drawer. */
const impactOptions = computed(
  () => columnMeta.value.find((meta) => meta.key === 'consequence')?.distinctValues ?? []
)

const funcSummary = computed(() =>
  filters.value.funcs.length > 0 ? `${filters.value.funcs.length} selected` : ''
)

const clinvarSummary = computed(() =>
  filters.value.clinvars.length > 0 ? `${filters.value.clinvars.length} selected` : ''
)

const annotationsSummary = computed(() => {
  const parts: string[] = []
  if (filters.value.starredOnly) parts.push('Starred')
  if (filters.value.hasCommentOnly) parts.push('Comments')
  if (filters.value.unreviewedHotOnly === true) parts.push('Unreviewed hot')
  if (filters.value.acmgClassifications.length > 0) {
    parts.push(`ACMG: ${filters.value.acmgClassifications.length}`)
  }
  return parts.join(', ')
})

const internalFrequencySummary = computed(() => summarizeInternalFilters(filters.value))

const frequencySummary = computed(() => summarizeGnomadAf(filters.value.maxGnomadAf))

const caddSummary = computed(() => summarizeCadd(filters.value.minCadd))

const panelsSummary = computed(() =>
  filters.value.activePanelIds.length > 0 ? `${filters.value.activePanelIds.length} panel(s)` : ''
)

const acmgFilterOptions = ACMG_FILTER_OPTIONS

const toggleImpactPreset = (value: string): void => {
  const current = selectedImpactPresets.value
  selectedImpactPresets.value = current.includes(value)
    ? current.filter((v) => v !== value)
    : [...current, value]
}

const toggleAcmgClassification = (value: string): void => {
  const current = filters.value.acmgClassifications
  filters.value.acmgClassifications = current.includes(value)
    ? current.filter((v: string) => v !== value)
    : [...current, value]
}
</script>

<style scoped>
:deep(.v-expansion-panel-title) {
  min-height: 36px !important;
  padding: 8px 12px;
}

:deep(.v-expansion-panel-text__wrapper) {
  padding: 8px 12px 12px;
}

/* Colour comes from text-medium-emphasis (the theme's 0.7): a 0.6 override
   fell to 4.39:1 on the drawer surface (axe color-contrast). */
.filter-section-header {
  font-size: 0.625rem;
  letter-spacing: 0.1em;
}

.preset-drawer-section {
  background: color-mix(in srgb, rgb(var(--v-theme-surface)) 95%, rgb(var(--v-theme-primary)));
}
</style>
