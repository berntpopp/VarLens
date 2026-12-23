<template>
  <v-dialog
    v-model="dialog"
    :max-width="step === 2 ? 960 : 700"
    :persistent="step === 3"
    scrollable
    transition="dialog-bottom-transition"
  >
    <v-card>
      <v-card-title class="d-flex align-center">
        <v-icon :icon="mdiDatabaseImport" class="mr-2" />
        Import Data
        <v-spacer />
        <v-btn
          v-if="step !== 3"
          aria-label="Close"
          icon
          variant="text"
          size="small"
          @click="handleClose"
        >
          <v-icon :icon="mdiClose" />
        </v-btn>
      </v-card-title>

      <div v-if="step > 1" class="d-flex align-center px-4 pb-2 ga-1">
        <template v-for="(s, i) in stepLabels" :key="i">
          <v-chip
            :color="i + 1 <= step ? 'primary' : undefined"
            :variant="i + 1 === step ? 'flat' : i + 1 < step ? 'tonal' : 'outlined'"
            size="x-small"
            label
          >
            {{ i + 1 }}. {{ s }}
          </v-chip>
          <v-icon v-if="i < stepLabels.length - 1" size="x-small" :icon="mdiChevronRight" />
        </template>
      </div>

      <v-divider />

      <v-alert
        v-if="cancelError || (importStore.phase === 'error' && importStore.errorMessage)"
        type="error"
        variant="tonal"
        closable
        class="mx-4 mt-3"
        @click:close="cancelError ? (cancelError = '') : importStore.reset()"
      >
        {{ cancelError || importStore.errorMessage }}
      </v-alert>

      <v-card-text v-if="step === 1" class="pa-4">
        <ImportSourceSelector
          :sources="IMPORT_SOURCES"
          :pending="sourceSelectionPending"
          :upload-file-name="importStore.webUpload?.fileName"
          :upload-file-index="(importStore.webUpload?.fileIndex ?? 0) + 1"
          :upload-total-files="importStore.webUpload?.totalFiles"
          :upload-percent="importStore.webUpload?.percent"
          :upload-loaded-bytes="importStore.uploadLoadedBytes"
          :upload-total-bytes="importStore.uploadTotalBytes"
          @select="selectSource"
          @cancel="importStore.cancelUpload()"
        />

        <v-expand-transition>
          <ZipPasswordPrompt
            v-if="zipPasswordNeeded"
            v-model:password="zipPassword"
            v-model:visible="showZipPassword"
            :error="zipError"
            :unlocking="zipUnlocking"
            @unlock="unlockZip"
            @cancel="cancelZip"
          />
        </v-expand-transition>
      </v-card-text>

      <v-card-text v-else-if="isVcfImport && step === 2">
        <VcfPreviewStep
          ref="vcfPreviewStep"
          v-model:field-profile="fieldProfile"
          :file-path="vcfFilePath"
          @selection-changed="onVcfSelectionChanged"
        />
      </v-card-text>

      <v-card-text v-else-if="step === 2">
        <BatchReviewPhase
          ref="batchReview"
          v-model:strip-text="stripText"
          v-model:fallback-build="batchFallbackBuild"
          v-model:duplicate-strategy="duplicateStrategy"
          :review-files="reviewFiles"
          :file-count="fileCount"
          :duplicate-count="hasSamples ? sampleDuplicateCount : duplicateCount"
          :has-empty-case-names="hasEmptyCaseNames"
          :sample-rows="sampleRows"
          @select-sample="selectSample"
          @rename-sample="renameSample"
        />
        <JsonFieldProfileStep
          v-if="selectedFilePaths.length > 0 && !/\.vcf(\.gz)?$/i.test(selectedFilePaths[0])"
          :key="selectedFilePaths[0]"
          v-model="fieldProfile"
          :file-path="selectedFilePaths[0]"
          :file-count="reviewFiles.length"
        />
      </v-card-text>

      <v-card-text v-else-if="step === 3">
        <BatchProgressPhase
          :current-file-name="currentFileName"
          :current-index="currentIndex"
          :total-files="totalFiles"
          :overall-percent="overallPercent"
          :variant-count="variantCount"
          :completed-files="liveProgress.completedFiles"
          :in-flight="liveProgress.inFlight"
        />
      </v-card-text>

      <v-card-text v-else-if="step === 4">
        <BatchSummaryPhase :summary="summary" />
      </v-card-text>

      <v-divider />

      <v-card-actions>
        <v-btn v-if="step === 2" variant="text" size="small" @click="handleBack">Back</v-btn>
        <v-spacer />
        <v-btn v-if="step === 3" variant="text" size="small" @click="continueInBackground">
          Continue in Background
        </v-btn>
        <v-btn v-if="step === 3" variant="text" size="small" @click="cancelImport">Cancel</v-btn>

        <v-btn
          v-if="isVcfImport && step === 2"
          color="primary"
          variant="flat"
          size="small"
          :disabled="vcfSelectedSamples.length === 0 || !vcfNamesValid || importStore.isActive"
          @click="vcfPreviewStep?.validate() && startVcfImport()"
        >
          {{
            importStore.isActive
              ? 'Import in progress...'
              : `Import ${vcfSelectedSamples.length} ${vcfSelectedSamples.length === 1 ? 'sample' : 'samples'}`
          }}
        </v-btn>

        <v-btn
          v-if="!isVcfImport && step === 2"
          color="primary"
          variant="flat"
          size="small"
          :disabled="hasEmptyCaseNames || hasNameErrors || fileCount === 0 || importStore.isActive"
          @click="batchReview?.validate() && startImport()"
        >
          {{
            importStore.isActive
              ? 'Import in progress...'
              : `Import ${fileCount} ${hasSamples ? 'case' : 'file'}${fileCount === 1 ? '' : 's'}`
          }}
        </v-btn>
        <v-btn v-if="step === 4" color="primary" variant="flat" size="small" @click="handleClose">
          Done
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { ref, computed, watch, onUnmounted } from 'vue'
import type { BatchImportOutcome } from '../../../../shared/types/batch-import'
import type { VcfSampleSelection } from '../../../../shared/types/vcf'
import { useApiService } from '../../composables/useApiService'
import { useImportSourceStep } from '../../composables/useImportSourceStep'
import { useImportWizardRun } from '../../composables/useImportWizardRun'
import { useImportWizardState } from '../../composables/useImportWizardState'
import { useZipImportCleanup } from '../../composables/useZipImportCleanup'
import { useImportStatusStore } from '../../stores/importStatusStore'
import BatchReviewPhase from '../batch-import/BatchReviewPhase.vue'
import BatchProgressPhase from '../batch-import/BatchProgressPhase.vue'
import BatchSummaryPhase from '../batch-import/BatchSummaryPhase.vue'
import ImportSourceSelector from './ImportSourceSelector.vue'
import { IMPORT_SOURCES } from './import-sources'
import VcfPreviewStep from './VcfPreviewStep.vue'
import JsonFieldProfileStep from './JsonFieldProfileStep.vue'
import ZipPasswordPrompt from './ZipPasswordPrompt.vue'
import { mdiChevronRight, mdiClose, mdiDatabaseImport } from '@mdi/js'

const { api } = useApiService()
const importStore = useImportStatusStore()

const emit = defineEmits<{
  'import-complete': [result: { caseId: number; variantCount: number; caseName: string }]
  'batch-import-complete': [result: BatchImportOutcome]
}>()

const vcfPreviewStep = ref<InstanceType<typeof VcfPreviewStep> | null>(null)
const batchReview = ref<InstanceType<typeof BatchReviewPhase> | null>(null)

const state = useImportWizardState()
const { dialog, step, cancelError, summary, fieldProfile } = state
const { isVcfImport, vcfFilePath, vcfSelectedSamples, vcfGenomeBuild } = state
const { vcfCaseNames, vcfNamesValid } = state
const { selectedFilePaths, zipPasswordNeeded, zipPassword } = state
const { showZipPassword, zipError, zipUnlocking, sourceSelectionPending } = state
const { reviewFiles, batchFallbackBuild, duplicateCount, fileCount } = state
const { duplicateStrategy, stripText, hasEmptyCaseNames } = state
const { rows: sampleRows, hasSamples, hasNameErrors } = state.sampleChoices
const { duplicateCount: sampleDuplicateCount } = state.sampleChoices
const { select: selectSample, rename: renameSample } = state.sampleChoices
const { currentIndex, totalFiles, currentFileName, overallPercent } = state
const { variantCount, liveProgress } = state

const stepLabels = computed(() => {
  if (isVcfImport.value) {
    return ['Source', 'VCF Preview', 'Import', 'Summary']
  }
  return ['Source', 'Review', 'Import', 'Summary']
})

const zipCleanup = useZipImportCleanup({
  cleanupRequest: (extractionId) => api!.batchImport.cleanupZipTemp(extractionId),
  checkDuplicatesRequest: (filePaths, strip, detectBuilds) =>
    api!.batchImport.checkDuplicates(filePaths, strip, detectBuilds),
  importStore,
  state
})
const { handleBack, cancelDuplicateRecheck } = zipCleanup
const { selectSource, unlockZip, cancelZip, abandonZipImport } = useImportSourceStep({
  api,
  importStore,
  state,
  zipCleanup
})
const { startVcfImport, startImport, cancelImport } = useImportWizardRun({
  api,
  importStore,
  state,
  zipCleanup,
  onImported: (totalImported) =>
    emit('batch-import-complete', {
      totalImported,
      ...(summary.value.cancelled && {
        notImported: summary.value.details.filter((d) => d.status === 'cancelled').length,
        unseen: !dialog.value
      })
    })
})

watch(stripText, () => {
  // Only what is typed in the review, not the reset before the next files are checked.
  if (step.value === 2) zipCleanup.scheduleDuplicateRecheck()
})

function onVcfSelectionChanged(options: VcfSampleSelection): void {
  vcfNamesValid.value = options.valid
  vcfSelectedSamples.value = options.selectedSamples
  vcfGenomeBuild.value = options.genomeBuild
  vcfCaseNames.value = options.caseNames
}

function continueInBackground(): void {
  importStore.dialogOpen = false
  dialog.value = false
}

function handleClose(): void {
  if (step.value === 3) {
    continueInBackground()
    return
  }
  abandonZipImport('dialog close')
  dialog.value = false
  if (step.value === 4 || importStore.phase === 'error') {
    importStore.reset()
  }
}

const reopen = (): void => {
  if (!importStore.isActive) return
  importStore.dialogOpen = true
  dialog.value = true
}

/** Closed during the import: a summary that came afterwards was not seen yet. */
let leftRunning = false

const show = (): void => {
  if (importStore.isActive || (leftRunning && step.value === 4)) {
    importStore.dialogOpen = true
    dialog.value = true
    return
  }
  abandonZipImport('next wizard open')
  state.reset()
  dialog.value = true
}

watch(dialog, (open) => {
  leftRunning = !open && step.value === 3
  if (!open && step.value !== 3) {
    abandonZipImport('dialog dismissal')
  }
  if (!open && (step.value === 4 || importStore.phase === 'error')) {
    importStore.reset()
  }
})

onUnmounted(() => {
  cancelDuplicateRecheck()
  if (step.value !== 3) abandonZipImport('component unmount')
})

defineExpose({ show, reopen })
</script>
