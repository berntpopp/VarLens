<template>
  <div class="gene-burden-view pa-3">
    <!-- Config panel -->
    <AssociationConfigPanel
      ref="configPanel"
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

    <!-- The form may be edited since: these are the settings behind the progress and the result. -->
    <v-alert
      v-if="shownSettings && (isEarlier || isFormChanged)"
      type="info"
      variant="tonal"
      density="compact"
      class="mb-3"
      data-testid="analysis-settings"
    >
      <template v-if="isEarlier">
        This analysis was started before this page was opened, or in another tab.
      </template>
      <template v-if="isFormChanged">
        The form above now has other settings than {{ results ? 'this result' : 'this analysis' }}.
      </template>
      Settings used:
      <div class="text-caption">{{ settingsText }}</div>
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
import { describeBurdenSettings, isSameBurdenSettings } from '../../utils/association-settings'
import type { BurdenSettings } from '../../../../shared/types/association-api'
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
  resumeAssociation,
  cancelAssociation: apiCancelAssociation,
  onAssociationProgress,
  loadCasesWithMetadata,
  loadConsequenceTerms,
  unavailableReason
} = useAssociation()

const cases = ref<CaseInfo[]>([])
const areCasesLoaded = ref(false)
const cohortGroups = ref<CohortGroup[]>([])
const consequenceTerms = ref<string[]>([])
const results = shallowRef<AssociationResultsData | null>(null)
const isRunning = ref(false)
const error = ref<string | null>(null)
const showWarnings = ref(false)
const activeTab = ref('table')
const progressCompleted = ref(0)
const progressTotal = ref(0)
const configPanel = ref<InstanceType<typeof AssociationConfigPanel> | null>(null)
/** Settings of the shown analysis, and whether another page started it. */
const shownSettings = shallowRef<BurdenSettings | null>(null)
const isEarlier = ref(false)

const isFormChanged = computed(() => {
  const form: BurdenSettings | undefined = configPanel.value?.settings
  const shown = shownSettings.value
  if (form === undefined || shown === null) return false
  if (!isRunning.value && results.value === null) return false
  return !isSameBurdenSettings(form, shown)
})
const settingsText = computed(() => {
  if (!shownSettings.value) return ''
  const names = areCasesLoaded.value ? new Map(cases.value.map((c) => [c.id, c.name])) : null
  return describeBurdenSettings(shownSettings.value, names).join(' · ')
})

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

/** Number of the analysis on screen; an older one no longer changes anything. */
let shownRun = 0

async function loadCases(): Promise<void> {
  try {
    const [data, terms] = await Promise.all([loadCasesWithMetadata(), loadConsequenceTerms()])
    consequenceTerms.value = terms
    cases.value = data.cases
    cohortGroups.value = data.cohortGroups
    areCasesLoaded.value = true
  } catch (err) {
    error.value = `Failed to load cases: ${formatError(err, 'unknown error')}`
  }
}

function beginRun(settings: BurdenSettings, progress = { completed: 0, total: 0 }): number {
  stopProgress()
  error.value = null
  results.value = null
  shownSettings.value = settings
  isEarlier.value = false
  isRunning.value = true
  progressCompleted.value = progress.completed
  progressTotal.value = progress.total
  cleanupProgress = onAssociationProgress((current) => {
    progressCompleted.value = current.completed
    progressTotal.value = current.total
  })
  return ++shownRun
}

function stopProgress(): void {
  cleanupProgress?.()
  cleanupProgress = null
}

/** `runNumber` is asked when the outcome is there: an earlier run gets its number once found. */
async function showOutcome(outcome: Promise<unknown>, runNumber: () => number): Promise<void> {
  const show = (change: () => void): void => {
    if (runNumber() !== shownRun) return
    change()
    isRunning.value = false
    stopProgress()
  }
  try {
    const result = unwrapIpcResult(await outcome) as AssociationResultsData | null
    show(() => (results.value = result))
  } catch (err) {
    show(() => (error.value = `Analysis failed: ${formatError(err, 'unknown error')}`))
  }
}

async function runAnalysis(config: BurdenSettings): Promise<void> {
  const run = beginRun(config)
  await showOutcome(apiRunAssociation(config), () => run)
}

/** Shows the analysis that was running, or had just finished, when this page was opened. */
async function resumeAnalysis(): Promise<void> {
  const before = shownRun
  let run = before
  const outcome = resumeAssociation(({ config, progress }) => {
    // Too late: the user has started one here, or left.
    if (shownRun !== before) return
    const loadError = error.value
    run = beginRun(config, progress)
    error.value = loadError
    isEarlier.value = true
    configPanel.value?.restore(config)
  })
  await showOutcome(outcome, () => run)
}

function cancelAnalysis(): void {
  apiCancelAssociation()
}

onMounted(async () => {
  // The groups of an earlier analysis can only be shown among the loaded cases.
  await loadCases()
  await resumeAnalysis()
})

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

// Leaving does not cancel: the analysis can be found again, and may be shown in another tab.
onBeforeUnmount(() => {
  shownRun++
  stopProgress()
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
