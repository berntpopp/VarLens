<template>
  <v-card variant="outlined" class="mb-3">
    <v-card-text class="pa-3">
      <div v-if="loading" class="d-flex justify-center py-2">
        <v-progress-circular indeterminate size="20" />
      </div>
      <template v-else>
        <!-- Status row -->
        <div class="d-flex align-center mb-3">
          <span class="text-body-medium text-muted mr-2" style="min-width: 60px">Status</span>
          <StatusSelector
            :model-value="currentStatus"
            aria-label="Affected status"
            style="max-width: 180px"
            @update:model-value="handleStatusChange"
          />
        </div>

        <!-- Sex row -->
        <div class="d-flex align-center mb-3">
          <span class="text-body-medium text-muted mr-2" style="min-width: 60px">Sex</span>
          <v-select
            :model-value="currentSex"
            :items="sexOptions"
            aria-label="Sex"
            item-title="label"
            item-value="value"
            density="compact"
            variant="outlined"
            hide-details
            style="max-width: 180px"
            :prepend-inner-icon="mdiGenderMaleFemale"
            @update:model-value="handleSexChange"
          />
        </div>

        <!-- Age row. One per case: leaving the fields saves, and it must be the case they were
             edited for, even when another case is already open. -->
        <div v-for="id in [caseId]" :key="id" class="d-flex align-start mb-3">
          <span class="text-body-medium text-muted mr-2 mt-2" style="min-width: 60px">Age</span>
          <DecimalField
            :model-value="currentAge"
            lazy
            :min="0"
            style="max-width: 120px"
            placeholder="Years"
            aria-label="Age in years"
            @update:model-value="handleAgeChange(id, $event)"
          />
          <span class="text-body-medium text-muted mx-2 mt-2">DOB</span>
          <v-text-field
            :model-value="currentDob"
            type="date"
            aria-label="Date of birth"
            density="compact"
            variant="outlined"
            hide-details="auto"
            :error-messages="dobError"
            style="max-width: 170px"
            @blur="handleDobCommit(id, $event)"
            @keydown.enter="handleDobCommit(id, $event)"
          />
        </div>

        <!-- Cohorts row -->
        <div class="d-flex align-start mb-3">
          <span class="text-body-medium text-muted mr-2 mt-2 flex-shrink-0" style="min-width: 60px"
            >Cohorts</span
          >
          <div class="flex-grow-1">
            <CohortCombobox
              :model-value="currentCohorts"
              :available-cohorts="allCohorts"
              @update:model-value="handleCohortsChange"
              @create:cohort="handleCreateCohort"
            />
          </div>
        </div>

        <!-- HPO Terms row -->
        <div class="d-flex align-start">
          <span class="text-body-medium text-muted mr-2 mt-2 flex-shrink-0" style="min-width: 60px"
            >Phenotypes</span
          >
          <div class="flex-grow-1">
            <HpoTermSelector
              :model-value="currentHpoTerms"
              @add:term="handleAssignHpoTerm"
              @update:term="handleAssignHpoTerm"
              @remove:term="handleRemoveHpoTerm"
            />
          </div>
        </div>
      </template>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import DecimalField from './filters/DecimalField.vue'
import StatusSelector from './StatusSelector.vue'
import CohortCombobox from './CohortCombobox.vue'
import HpoTermSelector from './HpoTermSelector.vue'
import type { HpoTermChange } from '../utils/hpo-term-status'
import { useCaseMetadata } from '../composables/useCaseMetadata'
import { useAppState } from '../composables/useAppState'
import { formatError } from '../utils/ipc-result'
import { logService } from '../services/LogService'
import { APP_CONFIG } from '../../../shared/config/app.config'
import type { AffectedStatus, CaseSex, CohortGroup } from '../../../shared/types/api'
import { mdiGenderMaleFemale } from '@mdi/js'

const props = defineProps<{
  caseId: number
}>()

const emit = defineEmits<{
  changed: []
}>()

const {
  loadMetadata,
  loadCohortGroups,
  getMetadata,
  isLoading,
  updateStatus,
  updateSex,
  updateAge,
  updateDob,
  setCaseCohorts,
  createAndAssignCohort,
  assignHpoTerm,
  removeHpoTerm,
  cohortGroupsCache
} = useCaseMetadata()

const { showSnack } = useAppState()

const sexOptions = [
  { label: 'Unknown', value: 'unknown' },
  { label: 'Male', value: 'male' },
  { label: 'Female', value: 'female' },
  { label: 'Other', value: 'other' }
]

// Computed state
const loading = computed(() => isLoading(props.caseId))
const metadata = computed(() => getMetadata(props.caseId))
const currentStatus = computed(() => metadata.value?.metadata?.affected_status ?? 'unknown')
const currentSex = computed(() => metadata.value?.metadata?.sex ?? 'unknown')
const currentAge = computed(() => metadata.value?.metadata?.age ?? null)
const currentDob = computed(() => metadata.value?.metadata?.date_of_birth ?? null)
const currentCohorts = computed(() => metadata.value?.cohorts ?? [])
const currentHpoTerms = computed(() => metadata.value?.hpoTerms ?? [])
const allCohorts = computed(() => cohortGroupsCache.value)

const dobError = ref('')

// Load metadata when caseId changes
watch(
  () => props.caseId,
  async (newCaseId) => {
    dobError.value = ''
    if (newCaseId) {
      await Promise.all([loadMetadata(newCaseId), loadCohortGroups()])
    }
  },
  { immediate: true }
)

// Handlers
async function runMutation(
  label: string,
  mutation: () => Promise<unknown>,
  emitChange = false
): Promise<void> {
  try {
    await mutation()
    if (emitChange) emit('changed')
  } catch (error) {
    const message = formatError(error, `Failed to ${label}.`)
    logService.error(`Failed to ${label}: ${message}`, 'CaseMetadataCard')
    showSnack(message, 'error', { timeout: APP_CONFIG.SNACKBAR_ERROR_MS })
  }
}

async function handleStatusChange(status: AffectedStatus) {
  await runMutation('update status', () => updateStatus(props.caseId, status))
}

async function handleSexChange(sex: CaseSex) {
  await runMutation('update sex', () => updateSex(props.caseId, sex))
}

async function handleAgeChange(caseId: number, age: number | null | undefined) {
  await runMutation('update age', () => updateAge(caseId, age ?? null))
}

/** Saves on Enter or when the field is left: a date being typed is '' or a wrong year. */
async function handleDobCommit(caseId: number, event: Event) {
  const { value, validity } = event.target as HTMLInputElement
  dobError.value = validity.badInput ? 'Enter a full date.' : ''
  const stored = getMetadata(caseId)?.metadata?.date_of_birth ?? ''
  if (validity.badInput || value === stored) return
  await runMutation('update date of birth', () => updateDob(caseId, value === '' ? null : value))
}

async function handleCohortsChange(cohorts: CohortGroup[]) {
  const cohortIds = cohorts.map((c) => c.id)
  await runMutation('set cohorts', () => setCaseCohorts(props.caseId, cohortIds), true)
}

async function handleCreateCohort(name: string) {
  await runMutation('create cohort', () => createAndAssignCohort(props.caseId, name), true)
}

async function handleAssignHpoTerm(term: HpoTermChange) {
  await runMutation(
    'assign HPO term',
    () =>
      assignHpoTerm(props.caseId, term.hpoId, term.hpoLabel, {
        excluded: term.excluded,
        key: term.key
      }),
    true
  )
}

async function handleRemoveHpoTerm(hpoId: string) {
  await runMutation('remove HPO term', () => removeHpoTerm(props.caseId, hpoId), true)
}
</script>
