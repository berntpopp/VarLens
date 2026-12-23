<template>
  <v-card variant="outlined" class="mb-3">
    <v-card-title class="d-flex align-center">
      <span class="text-h6">Gene Burden Analysis</span>
      <v-spacer />
      <v-btn
        v-if="hasResults"
        :aria-label="collapsed ? 'Expand configuration' : 'Collapse configuration'"
        variant="text"
        size="small"
        :icon="collapsed ? mdiChevronDown : mdiChevronUp"
        @click="collapsed = !collapsed"
      />
    </v-card-title>

    <v-card-text v-show="!collapsed">
      <!-- Group builders side by side -->
      <v-row>
        <v-col cols="6">
          <GroupBuilder
            v-model="groupAIds"
            label="Group A (Cases)"
            :all-cases="allCases"
            :cohort-groups="cohortGroups"
          />
        </v-col>
        <v-col cols="6">
          <GroupBuilder
            v-model="groupBIds"
            label="Group B (Controls)"
            :all-cases="allCases"
            :cohort-groups="cohortGroups"
          />
        </v-col>
      </v-row>

      <!-- Overlap warning -->
      <v-alert v-if="overlapCount > 0" type="error" variant="tonal" density="compact" class="mb-2">
        {{ overlapCount }} case(s) appear in both groups. Remove duplicates before running.
      </v-alert>

      <!-- Variant filters -->
      <v-expansion-panels variant="accordion" class="mb-2">
        <v-expansion-panel title="Variant Filters" eager>
          <v-expansion-panel-text eager>
            <!-- The chips select by impact level, the stored impact column of every variant.
                 Which consequence terms belong to a level is the annotator's decision; the
                 consequence selection is a separate filter on top of it. -->
            <div class="d-flex align-center mb-3">
              <span class="text-body-2 text-medium-emphasis mr-2">Impact:</span>
              <v-chip-group v-model="filters.consequences" multiple>
                <v-chip
                  v-for="preset in IMPACT_PRESETS"
                  :key="preset.value"
                  :value="preset.value"
                  :color="preset.color"
                  variant="outlined"
                  filter
                  size="small"
                >
                  {{ preset.label }}
                </v-chip>
              </v-chip-group>
            </div>

            <v-row dense>
              <v-col cols="4">
                <GnomadAfField v-model="filters.maxGnomadAf" />
              </v-col>

              <v-col cols="4">
                <CaddField v-model="filters.minCadd" />
              </v-col>

              <!-- Consequences with GroupedMultiSelect -->
              <v-col cols="4">
                <div class="mb-1">
                  <span class="text-body-2 text-medium-emphasis">Consequences:</span>
                </div>
                <GroupedMultiSelect
                  v-model:model-value="filters.funcs"
                  :config="consequenceGroups"
                  :available-values="consequenceTerms"
                  label="Consequences"
                  :icon="mdiFilterVariant"
                />
              </v-col>
            </v-row>

            <!-- Gene list input -->
            <v-row dense class="mt-2">
              <v-col cols="12">
                <v-textarea
                  v-model="geneListText"
                  label="Gene list (optional)"
                  placeholder="Paste gene symbols, one per line or comma-separated (e.g. BRCA1, TP53, EGFR)"
                  density="compact"
                  variant="outlined"
                  hide-details
                  rows="2"
                  auto-grow
                >
                  <template #prepend-inner>
                    <v-icon size="small" class="mr-1" :icon="mdiDna" />
                  </template>
                  <template #append-inner>
                    <v-chip v-if="parsedGeneList.length > 0" size="x-small" color="primary">
                      {{ parsedGeneList.length }} genes
                    </v-chip>
                  </template>
                </v-textarea>
              </v-col>
            </v-row>

            <!-- Extension column filters (Task 13 — cohort parity for Path 3) -->
            <div class="mt-3">
              <FilterTypeNarrowingChip
                :column-filters="filters.columnFilters"
                @clear-filter="handleClearTypeFilter"
              />
              <ExtensionColumnFilters
                v-if="scopeCaseIds.length > 0"
                :scope="{ caseIds: scopeCaseIds }"
                :model-value="filters.columnFilters"
                @update:model-value="onColumnFiltersUpdate"
              />
            </div>
          </v-expansion-panel-text>
        </v-expansion-panel>
      </v-expansion-panels>

      <!-- Analysis settings -->
      <v-row dense class="mb-2">
        <v-col cols="4">
          <v-radio-group
            v-model="primaryTest"
            label="Primary test"
            class="primary-test-group"
            density="compact"
            hide-details
            inline
          >
            <v-radio
              v-for="test in PRIMARY_TESTS"
              :key="test.value"
              :label="test.label"
              :value="test.value"
            />
          </v-radio-group>
        </v-col>
        <v-col cols="4">
          <v-select
            v-model="weightScheme"
            label="Weight scheme"
            :items="WEIGHT_SCHEMES"
            item-title="label"
            item-value="value"
            density="compact"
            variant="outlined"
            hide-details
          />
        </v-col>
        <v-col cols="4">
          <v-select
            v-model="selectedCovariates"
            label="Covariates"
            :items="covariateOptions"
            multiple
            chips
            density="compact"
            variant="outlined"
            hide-details
            closable-chips
          />
        </v-col>
      </v-row>
    </v-card-text>

    <v-card-actions v-show="!collapsed">
      <v-chip v-if="groupAIds.length > 0" size="small" color="primary" variant="tonal">
        Group A: {{ groupAIds.length }}
      </v-chip>
      <v-chip
        v-if="groupBIds.length > 0"
        size="small"
        color="secondary"
        variant="tonal"
        class="ml-1"
      >
        Group B: {{ groupBIds.length }}
      </v-chip>
      <v-spacer />
      <InvalidNumberFields :fields="numberForm.invalid.value" />
      <v-btn
        color="primary"
        variant="elevated"
        :disabled="!canRun || unavailableReason != null"
        :loading="running"
        :prepend-icon="mdiPlay"
        @click="handleRun"
      >
        Run Analysis
      </v-btn>
    </v-card-actions>
  </v-card>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import GroupBuilder from './GroupBuilder.vue'
import GroupedMultiSelect from '../GroupedMultiSelect.vue'
import CaddField from '../filters/CaddField.vue'
import ExtensionColumnFilters from '../filters/ExtensionColumnFilters.vue'
import FilterTypeNarrowingChip from '../filters/FilterTypeNarrowingChip.vue'
import GnomadAfField from '../filters/GnomadAfField.vue'
import InvalidNumberFields from '../filters/InvalidNumberFields.vue'
import { useNumberForm } from '../../composables/useNumberForm'
import { parseGeneList } from '../../utils/association-filters'
import { burdenFilterState, PRIMARY_TESTS, WEIGHT_SCHEMES } from '../../utils/association-settings'
import { buildIpcParams, IMPACT_PRESETS } from '../../utils/filters'
import { consequenceGroups } from '../../config/filterGroups'
import { mdiChevronDown, mdiChevronUp, mdiDna, mdiFilterVariant, mdiPlay } from '@mdi/js'
import { createFilterState } from '../../../../shared/filters/filterDefaults'
import type { FilterIpcParams, FilterState } from '../../../../shared/types/filters'
import type { ColumnFiltersParam } from '../../../../shared/types/column-filters'
import type { BurdenSettings } from '../../../../shared/types/association-api'

interface CaseInfo {
  id: number
  name: string
  status: string | null
  sex: string | null
  cohortIds: number[]
}

interface CohortGroup {
  id: number
  name: string
}

const props = defineProps<{
  allCases: CaseInfo[]
  cohortGroups: CohortGroup[]
  /** Consequence terms to offer besides those of the filter groups. */
  consequenceTerms?: string[]
  running?: boolean
  hasResults?: boolean
  /** Capability reason when association tests are unavailable (Run disabled). */
  unavailableReason?: string | null
}>()

/**
 * Burden-analysis config emitted on Run.
 *
 * `filters` is the shared FilterIpcParams shape (same contract as Paths 1/2)
 * with a panel-specific `gene_list` field merged in — the shared FilterState
 * only has a single `geneSymbol` substring, so the textarea-parsed gene list
 * is attached to the IPC payload inside handleRun() instead of living on the
 * FilterState type.
 */
const emit = defineEmits<{
  run: [
    config: {
      groupA_ids: number[]
      groupB_ids: number[]
      primary_test: string
      weight_scheme: string
      covariates: string[]
      filters: FilterIpcParams & { gene_list?: string[] }
      max_threads: number
    }
  ]
}>()

// Panel-local FilterState (NOT the case-view instance).
const filters = ref<FilterState>(createFilterState())
const numberForm = useNumberForm()

const collapsed = ref(false)
const groupAIds = ref<number[]>([])
const groupBIds = ref<number[]>([])
const primaryTest = ref('fisher')
const weightScheme = ref('uniform')
const selectedCovariates = ref<string[]>([])
const geneListText = ref('')

const covariateOptions = ['sex', 'age']

// Parse gene list from textarea — stays panel-local because the shared
// FilterState has a single `geneSymbol` substring field, not a list.
const parsedGeneList = computed(() => parseGeneList(geneListText.value))

const overlapCount = computed(() => {
  const setA = new Set(groupAIds.value)
  return groupBIds.value.filter((id) => setA.has(id)).length
})

const canRun = computed(
  () =>
    groupAIds.value.length > 0 &&
    groupBIds.value.length > 0 &&
    overlapCount.value === 0 &&
    numberForm.invalid.value.length === 0
)

// Scope for ExtensionColumnFilters — the metadata scope covers the union of
// both groups so SV/CNV/STR presence is computed against all analysed cases.
// When both groups are empty we don't mount the extension filters at all to
// avoid an IPC call with an empty caseIds array.
const scopeCaseIds = computed<number[]>(() => [
  ...new Set<number>([...groupAIds.value, ...groupBIds.value])
])

/**
 * Extension column filters update — assign the new dictionary to the shared
 * FilterState so the narrowing chip + buildIpcParams pick it up on next run.
 */
function onColumnFiltersUpdate(value: ColumnFiltersParam): void {
  filters.value.columnFilters = value
}

/**
 * Strip every key matching `${typeKey}.*` from filters.columnFilters when the
 * narrowing chip fires a type-level clear (e.g. "clear all SV filters").
 */
function handleClearTypeFilter(typeKey: string): void {
  const next: ColumnFiltersParam = { ...filters.value.columnFilters }
  for (const key of Object.keys(next)) {
    if (key.startsWith(`${typeKey}.`)) {
      delete next[key]
    }
  }
  filters.value.columnFilters = next
}

function handleRun(): void {
  // buildIpcParams serializes FilterState → FilterIpcParams (camelCase →
  // snake_case, drops empty/null values, clones arrays for IPC transport).
  // It covers gnomad_af_max, cadd_min, consequences, column_filters, etc.
  const ipcFilters: FilterIpcParams & { gene_list?: string[] } = buildIpcParams(filters.value)

  // gene_list is panel-local (see parsedGeneList); merge it into the IPC
  // payload here because it's not part of the shared FilterState contract.
  if (parsedGeneList.value.length > 0) {
    ipcFilters.gene_list = [...parsedGeneList.value]
  }

  emit('run', {
    groupA_ids: [...groupAIds.value],
    groupB_ids: [...groupBIds.value],
    primary_test: primaryTest.value,
    weight_scheme: weightScheme.value,
    covariates: [...selectedCovariates.value],
    filters: ipcFilters,
    max_threads: 4
  })
}

/** Shows the settings of an earlier analysis. Cases deleted since then cannot be selected. */
function restore(config: BurdenSettings): void {
  const stored = new Set(props.allCases.map((c) => c.id))
  groupAIds.value = config.groupA_ids.filter((id) => stored.has(id))
  groupBIds.value = config.groupB_ids.filter((id) => stored.has(id))
  primaryTest.value = config.primary_test
  weightScheme.value = config.weight_scheme
  selectedCovariates.value = [...config.covariates]
  filters.value = burdenFilterState(config.filters)
  geneListText.value = (config.filters.gene_list ?? []).join('\n')
}

// Expose internals for tests (see tests/renderer/components/association/*).
//
// WARNING for future test authors: writing directly to `filters.value.*`
// (e.g. `wrapper.vm.filters.maxGnomadAf = 5`) bypasses the parsing and the
// limits of the fields (DecimalField.vue), so `filters` can hold a value no
// user can enter. For user-flow-like tests, type into the actual inputs.
defineExpose({
  restore,
  groupAIds,
  groupBIds,
  filters,
  geneListText,
  handleRun,
  handleClearTypeFilter,
  onColumnFiltersUpdate,
  scopeCaseIds
})
</script>

<style scoped>
/* The group label is a heading for the radios: full emphasis for contrast (axe). */
.primary-test-group :deep(.v-label) {
  opacity: 1;
}
</style>
