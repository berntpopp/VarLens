<template>
  <div>
    <div class="d-flex gap-2 mb-4">
      <v-chip color="success" variant="flat">
        <v-icon start :icon="mdiCheckCircle" />
        Succeeded: {{ summary.succeeded }}
      </v-chip>
      <v-chip v-if="summary.failed > 0" color="error" variant="flat">
        <v-icon start :icon="mdiAlertCircle" />
        Failed: {{ summary.failed }}
      </v-chip>
      <v-chip v-if="summary.skipped > 0" color="secondary" variant="flat">
        <v-icon start :icon="mdiSkipNext" />
        Skipped: {{ summary.skipped }}
      </v-chip>
      <v-chip v-if="notImported.length > 0" color="secondary" variant="outlined">
        <v-icon start :icon="mdiCancel" />
        {{ CANCELLED_IMPORT_COPY.notImported }}: {{ notImported.length }}
      </v-chip>
    </div>

    <v-alert
      v-if="summary.cancelled"
      type="info"
      variant="tonal"
      class="mb-4"
      data-testid="import-cancelled"
    >
      <div>
        {{ CANCELLED_IMPORT_COPY.title }}
        <template v-if="imported.length === 0">{{ CANCELLED_IMPORT_COPY.nothing }}</template>
        <template v-else-if="notImported.length === 0">
          {{ CANCELLED_IMPORT_COPY.tooLate }}
        </template>
      </div>
      <div v-if="imported.length > 0">
        <strong>{{ CANCELLED_IMPORT_COPY.imported }}:</strong> {{ nameList(imported) }}
      </div>
      <div v-if="notImported.length > 0">
        <strong>{{ CANCELLED_IMPORT_COPY.notImported }}:</strong> {{ nameList(notImported) }}
      </div>
    </v-alert>

    <!-- ClinVar values the severity configuration does not know: imported and
         shown as they are, but ranked as unknown (#469). Tonal alert: its
         background derives from the theme's warning colour in light and dark. -->
    <v-alert
      v-for="notice in dataNotices"
      :key="notice.caseName + notice.summary"
      type="warning"
      variant="tonal"
      density="compact"
      class="mb-2 text-body-small"
      data-testid="import-data-warnings"
    >
      <strong>{{ notice.caseName }}:</strong> {{ notice.summary }}
    </v-alert>

    <v-expansion-panels v-if="summary.details.length > 0" variant="accordion">
      <v-expansion-panel v-for="(detail, i) in summary.details" :key="i">
        <v-expansion-panel-title>
          <div class="d-flex align-center gap-2">
            <v-icon
              v-if="detail.status === 'success'"
              color="success"
              size="small"
              :icon="mdiCheckCircle"
            />
            <v-icon
              v-else-if="detail.status === 'failed'"
              color="error"
              size="small"
              :icon="mdiAlertCircle"
            />
            <v-icon
              v-else-if="detail.status === 'cancelled'"
              color="secondary"
              size="small"
              :icon="mdiCancel"
            />
            <v-icon v-else color="secondary" size="small" :icon="mdiSkipNext" />
            <span>{{ detail.fileName }}</span>
            <span v-if="detail.variantCount !== undefined" class="text-body-small ml-2">
              ({{ detail.variantCount.toLocaleString() }} variants)
            </span>
          </div>
        </v-expansion-panel-title>
        <v-expansion-panel-text>
          <div v-if="detail.status === 'success'">
            <strong>Case:</strong> {{ detail.caseName }}<br />
            <strong>Variants:</strong> {{ detail.variantCount?.toLocaleString() }} imported
          </div>
          <div v-else-if="detail.status === 'failed'">
            <strong>Error:</strong> {{ detail.error }}
          </div>
          <div v-else-if="detail.status === 'cancelled'">
            <strong>{{ CANCELLED_IMPORT_COPY.notImported }}:</strong> {{ nameOf(detail) }} ({{
              CANCELLED_IMPORT_COPY.reason
            }})
          </div>
          <div v-else><strong>Reason:</strong> {{ detail.error ?? 'Skipped' }}</div>
        </v-expansion-panel-text>
      </v-expansion-panel>
    </v-expansion-panels>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { BatchFileDetail, BatchResult } from '../../../../shared/types/api'
import { CANCELLED_IMPORT_COPY } from '../../config/importConfig'
import { importDataNotices } from '../../utils/unranked-clinvar'
import { mdiAlertCircle, mdiCancel, mdiCheckCircle, mdiSkipNext } from '@mdi/js'

const props = defineProps<{
  summary: BatchResult
}>()

/** The list below the message has every file; the message names this many. */
const MAX_NAMES = 10

const imported = computed(() => props.summary.details.filter((d) => d.status === 'success'))
const notImported = computed(() => props.summary.details.filter((d) => d.status === 'cancelled'))
const nameOf = (detail: BatchFileDetail): string => detail.caseName ?? detail.fileName

function nameList(details: BatchFileDetail[]): string {
  const names = details.slice(0, MAX_NAMES).map(nameOf).join(', ')
  return details.length > MAX_NAMES ? `${names} and ${details.length - MAX_NAMES} more` : names
}

/** One compact warning per data warning of a file (unranked ClinVar values, gnomAD AF range). */
const dataNotices = computed(() =>
  props.summary.details.flatMap((detail) =>
    importDataNotices(detail).map((summary) => ({ caseName: detail.caseName, summary }))
  )
)
</script>
