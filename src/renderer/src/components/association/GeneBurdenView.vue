<template>
  <div class="gene-burden-view pa-3">
    <!-- Config panel -->
    <AssociationConfigPanel
      :all-cases="cases"
      :cohort-groups="cohortGroups"
      :consequence-terms="consequenceTerms"
      :running="isRunning"
      :has-results="results !== null"
      :unavailable-reason="unavailableReason"
      @run="runAnalysis"
    />

    <v-alert v-if="unavailableReason" type="info" variant="tonal" density="compact" class="mb-3">
      {{ unavailableReason }}
    </v-alert>

    <!-- Progress bar -->
    <div v-if="isRunning" class="mb-3">
      <v-progress-linear :model-value="progressPercent" color="primary" height="20" rounded>
        <template #default>
          <span class="text-caption"> {{ progressCompleted }} / {{ progressTotal }} genes </span>
        </template>
      </v-progress-linear>
      <v-btn variant="text" color="error" size="small" class="mt-1" @click="cancelAnalysis">
        Cancel
      </v-btn>
    </div>

    <!-- Error -->
    <v-alert
      v-if="error"
      type="error"
      variant="tonal"
      closable
      class="mb-3"
      @click:close="error = null"
    >
      {{ error }}
    </v-alert>

    <!-- Warnings -->
    <v-alert
      v-if="results && results.warnings.length > 0"
      type="warning"
      variant="tonal"
      density="compact"
      class="mb-3"
    >
      {{ results.warnings.length }} warning(s) during analysis
      <template #append>
        <v-btn size="x-small" variant="text" @click="showWarnings = !showWarnings">
          {{ showWarnings ? 'Hide' : 'Show' }}
        </v-btn>
      </template>
      <div
        v-if="showWarnings"
        class="mt-1 text-caption"
        style="max-height: 100px; overflow-y: auto"
      >
        <div v-for="(w, i) in results.warnings.slice(0, 50)" :key="i">
          {{ w }}
        </div>
        <div v-if="results.warnings.length > 50">
          ... and {{ results.warnings.length - 50 }} more
        </div>
      </div>
    </v-alert>

    <!-- Results summary -->
    <v-alert v-if="results" type="success" variant="tonal" density="compact" class="mb-3">
      Analysis complete: {{ testedResults.length }} genes tested, {{ significantCount }} significant
      (FDR &lt; 0.05 over {{ correctedCount }} {{ correctedCount === 1 ? 'gene' : 'genes' }} with a
      p-value) in {{ (results.elapsed_ms / 1000).toFixed(1) }}s
      <span v-if="untestedCount > 0">
        ({{ untestedCount }} {{ untestedCount === 1 ? 'gene' : 'genes' }}
        {{ ASSOCIATION_UNTESTED_SUMMARY_TEXT }})
      </span>
    </v-alert>

    <!-- Results tabs -->
    <v-tabs v-if="results" v-model="activeTab" color="secondary" class="mb-2">
      <v-tab value="table">Table</v-tab>
      <v-tab value="volcano">Volcano Plot</v-tab>
      <v-tab value="manhattan">Manhattan Plot</v-tab>
    </v-tabs>

    <v-tabs-window v-if="results" v-model="activeTab">
      <v-tabs-window-item value="table">
        <AssociationResultsTable
          :results="results.results"
          :primary-test="results.primary_test"
          :non-autosomal-variants="results.non_autosomal_variants"
        />
      </v-tabs-window-item>
      <v-tabs-window-item value="volcano">
        <VolcanoPlot :results="testedResults" :primary-test="results.primary_test" />
      </v-tabs-window-item>
      <v-tabs-window-item value="manhattan">
        <ManhattanPlot :results="testedResults" :primary-test="results.primary_test" />
      </v-tabs-window-item>
    </v-tabs-window>
  </div>
</template>

<script setup lang="ts">
import {
  ref,
  shallowRef,
  computed,
  inject,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  watch,
  type Ref
} from 'vue'
import AssociationConfigPanel from './AssociationConfigPanel.vue'
import AssociationResultsTable from './AssociationResultsTable.vue'
import VolcanoPlot from './VolcanoPlot.vue'
import ManhattanPlot from './ManhattanPlot.vue'
import { useAssociation } from '../../composables/useAssociation'
import { isOneOf, useCaseChanges } from '../../composables/useCaseEvents'
import { useStoredCasesChanged } from '../../composables/useStoredCasesChanged'
import { unwrapIpcResult } from '../../../../shared/types/errors'
import { formatError } from '../../utils/ipc-result'
import { isTestedGene, type AssociationResultRow } from '../../utils/association-results'
import { ASSOCIATION_UNTESTED_SUMMARY_TEXT } from '../../../../shared/config/domain.config'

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

interface AssociationResultsData {
  results: AssociationResultRow[]
  warnings: string[]
  elapsed_ms: number
  primary_test: string
  non_autosomal_variants: number
}

const {
  runAssociation: apiRunAssociation,
  cancelAssociation: apiCancelAssociation,
  onAssociationProgress,
  loadCasesWithMetadata,
  loadConsequenceTerms,
  unavailableReason
} = useAssociation()

const cases = ref<CaseInfo[]>([])
const cohortGroups = ref<CohortGroup[]>([])
const consequenceTerms = ref<string[]>([])
const results = shallowRef<AssociationResultsData | null>(null)
const isRunning = ref(false)
const error = ref<string | null>(null)
const showWarnings = ref(false)
const activeTab = ref('table')
const progressCompleted = ref(0)
const progressTotal = ref(0)

const progressPercent = computed(() =>
  progressTotal.value > 0 ? (progressCompleted.value / progressTotal.value) * 100 : 0
)

const significantCount = computed(
  () => results.value?.results.filter((r) => r.q_value !== null && r.q_value < 0.05).length ?? 0
)

// Table, plots and summary show the same tested set; the table's export keeps every gene.
const testedResults = computed(() => results.value?.results.filter(isTestedGene) ?? [])
const untestedCount = computed(
  () => (results.value?.results.length ?? 0) - testedResults.value.length
)

// The denominator of the FDR correction: a gene without a primary p-value has no q-value.
const correctedCount = computed(
  () => results.value?.results.filter((r) => r.q_value !== null).length ?? 0
)

let cleanupProgress: (() => void) | null = null

async function loadCases(): Promise<void> {
  try {
    const [data, terms] = await Promise.all([loadCasesWithMetadata(), loadConsequenceTerms()])
    consequenceTerms.value = terms
    cases.value = data.cases
    cohortGroups.value = data.cohortGroups
  } catch (err) {
    error.value = `Failed to load cases: ${formatError(err, 'unknown error')}`
  }
}

async function runAnalysis(config: unknown): Promise<void> {
  error.value = null
  results.value = null
  isRunning.value = true
  progressCompleted.value = 0
  progressTotal.value = 0

  // Listen for progress
  cleanupProgress = onAssociationProgress((progress: { completed: number; total: number }) => {
    progressCompleted.value = progress.completed
    progressTotal.value = progress.total
  })

  try {
    results.value = unwrapIpcResult(await apiRunAssociation(config)) as AssociationResultsData
  } catch (err) {
    error.value = `Analysis failed: ${formatError(err, 'unknown error')}`
  } finally {
    isRunning.value = false
    if (cleanupProgress !== null) {
      cleanupProgress()
      cleanupProgress = null
    }
  }
}

function cancelAnalysis(): void {
  apiCancelAssociation()
}

onMounted(loadCases)

// The cases to choose from, with their groups, status and sex, follow what others
// change, while they are on screen. The cases already chosen stay chosen.
const isVariantsTab = inject<Ref<boolean>>('cohortVariantsTabActive', ref(false))
const isActivated = ref(true)
onActivated(() => (isActivated.value = true))
onDeactivated(() => (isActivated.value = false))
const isShown = computed(() => isActivated.value && !isVariantsTab.value)
const areCasesOutdated = ref(false)
watch([isShown, areCasesOutdated], () => {
  if (!isShown.value || !areCasesOutdated.value) return
  areCasesOutdated.value = false
  void loadCases()
})
useCaseChanges((changes) => {
  if (changes.some((change) => isOneOf(change, 'metadata', 'sex', 'cohorts', 'cohort-list'))) {
    areCasesOutdated.value = true
  }
})
useStoredCasesChanged(() => (areCasesOutdated.value = true))

onBeforeUnmount(() => {
  if (cleanupProgress) {
    cleanupProgress()
    cleanupProgress = null
  }
})

const refresh = async (): Promise<void> => {
  await loadCases()
}

defineExpose({ refresh })
</script>

<style scoped>
.gene-burden-view {
  overflow-y: auto;
  max-height: calc(100vh - 120px);
}
</style>
