<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue'
import type { VepTranscriptConsequence } from '../../../shared/types/vep'
import { useTranscripts } from '../composables/useTranscripts'
import { getImpactColor } from '../composables/useTableColors'
import { mergeTranscripts, type UnifiedTranscriptRow } from '../utils/mergeTranscripts'
import { vepCompletes, vepTranscriptToStore } from '../utils/vepTranscriptRow'
import { formatHgvs } from '../utils/formatters'
import { EMPTY_VALUE_PLACEHOLDER } from '../config/displayConfig'
import IconButton from './common/IconButton.vue'

/** WCAG 2.1.1: Vuetify's horizontally scrollable table wrapper must be keyboard-reachable. */
function makeScrollRegionFocusable(vnode: { el: unknown }): void {
  const wrapper = (vnode.el as HTMLElement | null)?.querySelector('.v-table__wrapper')
  wrapper?.setAttribute('tabindex', '0')
  wrapper?.setAttribute('role', 'region')
  wrapper?.setAttribute('aria-label', 'Transcripts')
}
import {
  mdiCheckAll,
  mdiChevronDown,
  mdiChevronUp,
  mdiCloud,
  mdiCloudDownload,
  mdiDatabase
} from '@mdi/js'

const props = defineProps<{
  variantId: number | null
  vepTranscripts: VepTranscriptConsequence[]
  vepLoading: boolean
  /** Why the last VEP request failed; null when it did not. */
  vepError?: string | null
  mode: 'case' | 'cohort'
  variantChr?: string
  variantPos?: number
  /** The transcript that the variant is shown with. */
  variantTranscript?: string | null
  variantRef?: string
  variantAlt?: string
  fetchVep?: (chr: string, pos: number, ref: string, alt: string) => Promise<void>
  /** Why on-demand VEP is unavailable (web: the admin has not enabled it). */
  fetchVepUnavailableReason?: string | null
}>()

const emit = defineEmits<{
  'transcript-switched': []
}>()

// Only use DB transcripts in case mode with a valid variantId
const variantIdRef = toRef(props, 'variantId')
const {
  transcripts: dbTranscripts,
  loading: dbLoading,
  error: transcriptError,
  switchTranscript,
  insertAndSwitch
} = useTranscripts(variantIdRef, () => props.variantTranscript)

// Merged transcript list
const mergedRows = computed(() =>
  mergeTranscripts(props.mode === 'case' ? dbTranscripts.value : [], props.vepTranscripts)
)

const isLoading = computed(() => {
  if (props.mode === 'case') return dbLoading.value || props.vepLoading
  return props.vepLoading
})

const hasTranscripts = computed(() => mergedRows.value.length > 0)

const tableExpanded = ref(false)
const vepFetched = ref(false)
const vepFailure = computed(() =>
  vepFetched.value && !props.vepLoading ? (props.vepError ?? null) : null
)
const canFetchVep = computed(
  () =>
    props.fetchVep !== undefined &&
    props.variantChr !== undefined &&
    props.variantPos !== undefined &&
    props.variantRef !== undefined &&
    props.variantAlt !== undefined &&
    !props.vepLoading &&
    (!vepFetched.value || vepFailure.value !== null)
)

// Reset VEP state when variant changes
watch(
  () => [props.variantChr, props.variantPos, props.variantRef, props.variantAlt],
  () => {
    vepFetched.value = false
  }
)

async function handleFetchVep(): Promise<void> {
  if (!canFetchVep.value || props.fetchVep === undefined) return
  vepFetched.value = true
  await props.fetchVep(props.variantChr!, props.variantPos!, props.variantRef!, props.variantAlt!)
}

const headers = computed(() => {
  const cols = [
    { title: 'Source', key: 'source', sortable: false, width: '90px' },
    { title: 'Transcript', key: 'transcript_id', sortable: false },
    { title: 'Gene', key: 'gene_symbol', sortable: false },
    { title: 'Impact', key: 'consequence', sortable: false },
    { title: 'cDNA', key: 'cdna', sortable: false },
    { title: 'Protein', key: 'aa_change', sortable: false },
    { title: 'Status', key: 'status', sortable: false, width: '220px' }
  ]
  return cols
})

function sourceIcon(source: string): string {
  if (source === 'imported') return mdiDatabase
  if (source === 'vep') return mdiCloud
  return mdiCheckAll
}

function sourceColor(source: string): string {
  if (source === 'imported') return 'secondary'
  if (source === 'vep') return 'info'
  return 'success'
}

function sourceLabel(source: string): string {
  if (source === 'imported') return 'Import'
  if (source === 'vep') return 'VEP'
  return 'Both'
}

function vepSourceColor(vepSource: string | null): string {
  if (vepSource === 'RefSeq') return 'secondary'
  if (vepSource === 'Ensembl') return 'primary'
  return 'muted'
}

/**
 * SO term (e.g. "missense_variant") shown as the consequence chip's tooltip.
 * Prefers the canonical `func` field (populated for both DB- and VEP-sourced
 * rows); falls back to `consequence_terms` for defense-in-depth in case a
 * caller only populated the latter.
 */
function consequenceTooltip(row: UnifiedTranscriptRow): string | null {
  if (row.func !== null && row.func.length > 0) {
    return row.func
  }
  if (row.consequence_terms !== null && row.consequence_terms.length > 0) {
    return row.consequence_terms.join(', ')
  }
  return null
}

/** Why a row cannot be taken over, or null when it can. */
function useBlockedReason(row: UnifiedTranscriptRow): string | null {
  if (row._dbRow !== null || row._vepRow === null) return null
  if (vepTranscriptToStore(row._vepRow) !== null) return null
  return 'VEP gives no cDNA (HGVS) description for this transcript, so using it would leave the variant without cDNA and protein change.'
}

async function handleUse(row: UnifiedTranscriptRow): Promise<void> {
  const { _dbRow: db, _vepRow: vep } = row
  // A VEP-only transcript is stored first; a stored one without HGVS is completed.
  const toStore =
    vep !== null && (db === null || vepCompletes(db, vep)) ? vepTranscriptToStore(vep) : null

  let success = false
  if (toStore !== null) {
    success = await insertAndSwitch(toStore)
  } else if (db !== null) {
    success = await switchTranscript(db.transcript_id)
  }

  if (success) {
    emit('transcript-switched')
  }
}
</script>

<template>
  <v-card variant="outlined" class="mb-4">
    <v-card-title class="d-flex align-center text-body-large py-2 px-4">
      <h3 class="section-heading">Transcripts</h3>
      <v-chip v-if="hasTranscripts" size="x-small" class="ml-2" color="secondary">
        {{ mergedRows.length }}
      </v-chip>
      <v-spacer />
      <v-btn
        v-if="canFetchVep"
        size="small"
        variant="tonal"
        color="primary"
        :prepend-icon="mdiCloudDownload"
        @click="handleFetchVep"
      >
        {{ vepFailure === null ? 'Fetch VEP' : 'Retry VEP' }}
      </v-btn>
      <v-chip
        v-if="vepFetched && !vepLoading && vepFailure === null && vepTranscripts.length > 0"
        size="x-small"
        color="info"
        variant="outlined"
      >
        VEP loaded
      </v-chip>
      <IconButton
        v-if="hasTranscripts"
        :label="tableExpanded ? 'Collapse transcript table' : 'Expand transcript table'"
        :icon="tableExpanded ? mdiChevronUp : mdiChevronDown"
        :aria-expanded="tableExpanded"
        size="x-small"
        class="ml-1"
        @click="tableExpanded = !tableExpanded"
      />
    </v-card-title>

    <v-divider />

    <div
      v-if="fetchVep === undefined && fetchVepUnavailableReason"
      class="px-4 pt-2 text-body-small text-medium-emphasis"
      role="note"
      data-testid="vep-unavailable-reason"
    >
      {{ fetchVepUnavailableReason }}
    </div>

    <v-alert
      v-if="vepFailure !== null"
      type="warning"
      variant="tonal"
      density="compact"
      class="ma-2"
      data-testid="vep-error"
    >
      VEP annotation failed: {{ vepFailure }}
    </v-alert>
    <v-alert
      v-if="transcriptError !== null"
      type="error"
      variant="tonal"
      density="compact"
      class="ma-2"
      data-testid="transcript-error"
    >
      {{ transcriptError }}
    </v-alert>

    <v-progress-linear v-if="isLoading" indeterminate color="primary" />

    <div v-if="!isLoading && !hasTranscripts" class="pa-4 text-body-medium text-medium-emphasis">
      No transcript annotations available for this variant.
    </div>

    <div
      v-if="hasTranscripts"
      class="transcript-scroll-wrapper"
      role="region"
      aria-label="Transcript annotations"
      tabindex="0"
      :style="{ maxHeight: tableExpanded ? 'none' : '280px', overflowY: 'auto' }"
    >
      <v-data-table
        :headers="headers"
        :items="mergedRows"
        density="compact"
        :items-per-page="-1"
        hide-default-footer
        class="transcript-table"
        @vue:mounted="makeScrollRegionFocusable"
      >
        <template #[`item.transcript_id`]="{ item }">
          <span class="text-body-medium">{{ item.transcript_id }}</span>
          <v-chip
            v-if="item.vep_source"
            :color="vepSourceColor(item.vep_source)"
            size="x-small"
            label
            class="ml-1"
          >
            {{ item.vep_source }}
          </v-chip>
        </template>

        <template #[`item.source`]="{ item }">
          <v-chip
            :color="sourceColor(item.source)"
            size="x-small"
            label
            :prepend-icon="sourceIcon(item.source)"
          >
            {{ sourceLabel(item.source) }}
          </v-chip>
        </template>

        <template #[`item.consequence`]="{ item }">
          <v-tooltip v-if="item.impact || item.consequence" :text="consequenceTooltip(item) ?? ''">
            <template #activator="{ props: tooltipProps }">
              <v-chip
                v-bind="consequenceTooltip(item) !== null ? tooltipProps : undefined"
                :color="getImpactColor(item.impact ?? item.consequence)"
                size="x-small"
                label
              >
                {{ item.impact ?? item.consequence }}
              </v-chip>
            </template>
          </v-tooltip>
          <span v-else class="text-medium-emphasis">{{ EMPTY_VALUE_PLACEHOLDER }}</span>
        </template>

        <template #[`item.cdna`]="{ value }">
          <span class="text-body-medium">{{ formatHgvs(value) ?? EMPTY_VALUE_PLACEHOLDER }}</span>
        </template>

        <template #[`item.aa_change`]="{ value }">
          <span class="text-body-medium">{{ formatHgvs(value) ?? EMPTY_VALUE_PLACEHOLDER }}</span>
        </template>

        <template #[`item.status`]="{ item }">
          <div class="d-flex ga-1 align-center">
            <v-chip v-if="item.is_selected" size="x-small" color="primary" label> Selected </v-chip>
            <v-chip v-if="item.is_mane_select" size="x-small" color="success" label> MANE </v-chip>
            <v-chip v-if="item.is_canonical" size="x-small" color="muted" label> Canonical </v-chip>
            <v-tooltip
              v-if="mode === 'case' && !item.is_selected"
              :text="useBlockedReason(item) ?? ''"
              :disabled="useBlockedReason(item) === null"
              max-width="320"
            >
              <template #activator="{ props: tooltipProps }">
                <!-- aria-disabled, not disabled: the reason must stay reachable by hover and focus -->
                <v-btn
                  v-bind="tooltipProps"
                  size="x-small"
                  variant="text"
                  color="primary"
                  :class="{ 'use-blocked': useBlockedReason(item) !== null }"
                  :aria-disabled="useBlockedReason(item) !== null ? 'true' : undefined"
                  :aria-description="useBlockedReason(item) ?? undefined"
                  @click="handleUse(item)"
                >
                  Use
                </v-btn>
              </template>
            </v-tooltip>
          </div>
        </template>
      </v-data-table>
    </div>
  </v-card>
</template>

<style scoped>
.section-heading {
  font: inherit;
  margin: 0;
}

.use-blocked {
  opacity: var(--v-disabled-opacity);
  cursor: not-allowed;
}

.transcript-table :deep(th) {
  font-size: 0.75rem !important;
}
</style>
