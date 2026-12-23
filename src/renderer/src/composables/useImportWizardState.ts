/** The state of one pass through the import wizard; `reset` starts a fresh one. */
import { computed, ref, watch } from 'vue'
import type {
  BatchProgressEvent,
  BatchResult,
  DuplicateCheckItem,
  DuplicateChoice
} from '../../../shared/types/api'
import { emptyBatchResult } from '../components/import/batch-status'
import { useImportStatusStore } from '../stores/importStatusStore'
import { useSettingsStore } from '../stores/settingsStore'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { useApiService } from './useApiService'
import { useBatchSampleChoices } from './useBatchSampleChoices'

export type ImportWizardState = ReturnType<typeof useImportWizardState>

export function useImportWizardState() {
  const { api } = useApiService()
  const settings = useSettingsStore()
  const importStore = useImportStatusStore()

  const dialog = ref(false)
  const step = ref(1)
  const cancelError = ref('')

  const isVcfImport = ref(false)
  const vcfFilePath = ref('')
  const vcfSelectedSamples = ref<string[]>([])
  const vcfGenomeBuild = ref<string | null>(null)
  const vcfCaseNames = ref(new Map<string, string>())
  const vcfNamesValid = ref(true)
  // This import's field profile: starts from the Settings default with each selection.
  const fieldProfile = ref(settings.importFieldProfile)

  const selectedFilePaths = ref<string[]>([])
  const isZipImport = ref(false)
  const zipPath = ref('')
  const zipExtractionId = ref('')
  const zipPasswordNeeded = ref(false)
  const zipPassword = ref('')
  const showZipPassword = ref(false)
  const zipError = ref('')
  const zipUnlocking = ref(false)
  const sourceSelectionPending = ref(false)

  const reviewFiles = ref<DuplicateCheckItem[]>([])
  const batchFallbackBuild = ref<string | null>(null)
  const duplicateCount = ref(0)
  const duplicateStrategy = ref<DuplicateChoice>('skip')
  const stripText = ref('')
  const sampleChoices = useBatchSampleChoices({
    reviewFiles,
    selectedFilePaths,
    stripText,
    listCaseNames: async () => {
      const cases = await api!.cases.list()
      return unwrapIpcResult(cases).map((item) => item.name)
    }
  })
  const fileCount = sampleChoices.caseCount
  const hasEmptyCaseNames = computed(() =>
    reviewFiles.value.some((f) => f.samples === undefined && f.caseName.trim() === '')
  )

  const currentIndex = ref(0)
  const totalFiles = ref(0)
  const currentFileName = ref('')
  const overallPercent = ref(0)
  const variantCount = ref(0)
  const liveProgress = ref<Partial<BatchProgressEvent>>({}) // parallel batches: done count + running files
  const cancellationPending = ref(false)
  const summary = ref<BatchResult>(emptyBatchResult())

  // Files left out of an otherwise uploaded selection, in one line; cleared by the next selection.
  watch(
    () => importStore.webUpload,
    (upload) => {
      if (upload?.status === 'skipped') cancelError.value = upload.message ?? ''
      else if (upload?.status === 'started' && upload.fileIndex === 0) cancelError.value = ''
    },
    { flush: 'sync' }
  )

  /** What was chosen for the files of one selection; the next selection starts without it. */
  function resetSelection(): void {
    selectedFilePaths.value = []
    isVcfImport.value = false
    vcfFilePath.value = ''
    vcfSelectedSamples.value = []
    vcfGenomeBuild.value = null
    vcfCaseNames.value = new Map()
    vcfNamesValid.value = true
    fieldProfile.value = settings.importFieldProfile
    isZipImport.value = false
    zipPath.value = ''
    zipExtractionId.value = ''
    zipPasswordNeeded.value = false
    zipPassword.value = ''
    zipError.value = ''
    showZipPassword.value = false
    zipUnlocking.value = false
    reviewFiles.value = []
    batchFallbackBuild.value = null
    duplicateCount.value = 0
    duplicateStrategy.value = 'skip'
    stripText.value = ''
  }

  function reset(): void {
    step.value = 1
    cancelError.value = ''
    resetSelection()
    sourceSelectionPending.value = false
    importStore.clearWebUpload()
    cancellationPending.value = false
    currentIndex.value = 0
    totalFiles.value = 0
    currentFileName.value = ''
    overallPercent.value = 0
    variantCount.value = 0
    liveProgress.value = {}
    summary.value = emptyBatchResult()
  }

  return {
    dialog,
    step,
    cancelError,
    isVcfImport,
    vcfFilePath,
    vcfSelectedSamples,
    vcfGenomeBuild,
    vcfCaseNames,
    vcfNamesValid,
    fieldProfile,
    selectedFilePaths,
    isZipImport,
    zipPath,
    zipExtractionId,
    zipPasswordNeeded,
    zipPassword,
    showZipPassword,
    zipError,
    zipUnlocking,
    sourceSelectionPending,
    reviewFiles,
    batchFallbackBuild,
    duplicateCount,
    fileCount,
    duplicateStrategy,
    stripText,
    hasEmptyCaseNames,
    sampleChoices,
    currentIndex,
    totalFiles,
    currentFileName,
    overallPercent,
    variantCount,
    liveProgress,
    cancellationPending,
    summary,
    resetSelection,
    reset
  }
}
