<template>
  <v-dialog
    :model-value="isOpen"
    max-width="800"
    scrollable
    aria-label="Database Overview"
    @update:model-value="close"
  >
    <v-card>
      <v-card-title class="d-flex align-center">
        <v-icon class="mr-2" :icon="mdiChartBoxOutline" />
        Database Overview
        <v-spacer />
        <v-btn aria-label="Close" :icon="mdiClose" variant="text" size="small" @click="close" />
      </v-card-title>
      <v-divider />
      <v-card-text>
        <v-progress-linear v-if="loading" indeterminate class="mb-4" />

        <template v-else-if="overview">
          <OverviewStatsGrid :summary="overview.summary" :summary-stale="summaryStale" />

          <OverviewCohortSection
            :cohort-groups="overview.cohortGroups"
            @refresh="loadOverview({ quiet: true })"
          />

          <OverviewTagsSection :tags="overview.tags" @refresh="loadOverview({ quiet: true })" />

          <OverviewPhenotypesSection :phenotypes="overview.topPhenotypes" />
        </template>

        <!-- Error / empty fallback -->
        <div v-else-if="error" class="text-error text-body-medium py-4">
          <v-icon size="small" class="mr-1" :icon="mdiAlertCircle" />
          {{ error }}
        </div>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { DatabaseOverview } from '../../../shared/types/database-overview'
import { useApiService } from '../composables/useApiService'
import { isOneOf, useCaseChanges } from '../composables/useCaseEvents'
import { useDialogClose } from '../composables/useDialogClose'
import { watchSummaryFreshness } from '../composables/useSummaryFreshness'
import OverviewStatsGrid from './database-overview/OverviewStatsGrid.vue'
import OverviewCohortSection from './database-overview/OverviewCohortSection.vue'
import OverviewTagsSection from './database-overview/OverviewTagsSection.vue'
import OverviewPhenotypesSection from './database-overview/OverviewPhenotypesSection.vue'
import { mdiAlertCircle, mdiChartBoxOutline, mdiClose } from '@mdi/js'
import { logService } from '../services/LogService'
import { isIpcError, unwrapIpcResult } from '../../../shared/types/errors'
import { getCurrentUnsupportedReason } from '../utils/backend-capabilities'

const { api } = useApiService()

/** The figures are of the whole database: read again at most this often. */
const OVERVIEW_GATHER_MS = 2000

const isOpen = ref(false)
const mayClose = useDialogClose()
function close(): void {
  if (mayClose()) isOpen.value = false
}
const loading = ref(false)
const error = ref<string | null>(null)
const overview = ref<DatabaseOverview | null>(null)

async function getOverviewBlockReason(): Promise<string | null> {
  return getCurrentUnsupportedReason('cases.overview')
}

let loadSeq = 0

/** Load overview data from the database IPC endpoint */
async function loadOverview(options: { quiet?: boolean } = {}): Promise<void> {
  // Guard for browser dev mode (no preload)
  if (!api) {
    return
  }

  const seq = ++loadSeq
  error.value = null
  const reason = await getOverviewBlockReason()
  if (seq !== loadSeq || !isOpen.value) return
  if (reason !== null) {
    logService.warn(reason, 'backend-capabilities')
    overview.value = null
    error.value = reason
    return
  }

  // A refresh after a rebuild swaps the figures in place, without the loader.
  loading.value = options.quiet !== true
  try {
    const data = unwrapIpcResult(await api.database.getOverview())
    if (seq !== loadSeq || !isOpen.value) return
    // Normalize: ensure new annotation fields have safe defaults
    if (data.summary.starred_variants === undefined) {
      data.summary.starred_variants = 0
    }
    if (data.summary.acmg_counts === undefined) {
      data.summary.acmg_counts = {
        pathogenic: 0,
        likely_pathogenic: 0,
        vus: 0,
        likely_benign: 0,
        benign: 0
      }
    }
    overview.value = data
    // Figures from a cohort summary that is being rebuilt are marked, and
    // reloaded when the rebuild is through (event on desktop, poll on web).
    if (data.warnings?.staleSummary === true) freshness?.markStale()
    freshness?.start()
  } catch (err) {
    if (seq !== loadSeq || !isOpen.value) return
    logService.error(
      'Failed to load database overview: ' +
        (err instanceof Error
          ? err.message
          : isIpcError(err)
            ? (err.userMessage ?? err.message)
            : String(err)),
      'database'
    )
    error.value = 'Failed to load database overview.'
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

const freshness = api
  ? watchSummaryFreshness({
      cohortApi: api.cohort,
      onFresh: () => {
        if (isOpen.value) void loadOverview({ quiet: true })
      }
    })
  : null
const summaryStale = computed(() => freshness?.stale.value ?? false)

// Load data when dialog opens
watch(isOpen, async (open) => {
  if (open) {
    await loadOverview()
  } else {
    freshness?.stop()
  }
})
onBeforeUnmount(() => freshness?.stop())
useCaseChanges((changes) => {
  if (isOpen.value && changes.some((change) => isOneOf(change, 'hpo', 'cohorts', 'cohort-list'))) {
    void loadOverview({ quiet: true })
  }
}, OVERVIEW_GATHER_MS)

const show = (): void => {
  isOpen.value = true
}

defineExpose({ show })
</script>
