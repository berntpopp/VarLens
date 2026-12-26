import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import type { BatchFileStatus } from '../../../shared/types/api'
import type { ImportDataReport } from '../../../shared/types/import'
import type { WebUploadReport } from '../../../shared/types/web-upload'
import { webUploadLink } from '../../../shared/utils/web-upload-link'
import { isFromOtherDatabase } from '../utils/ipc-result'
import { importDataNotices, logImportDataWarnings } from '../utils/unranked-clinvar'

export type ImportPhase =
  'idle' | 'uploading' | 'importing' | 'finalizing' | 'complete' | 'error' | 'cancelled'

export interface ImportFileDetail extends ImportDataReport {
  filePath: string
  fileName: string
  caseName: string
  status: BatchFileStatus
  variantCount?: number
  error?: string
}

export const useImportStatusStore = defineStore('importStatus', () => {
  const phase = ref<ImportPhase>('idle')
  const currentFileIndex = ref(0)
  const totalFiles = ref(0)
  const currentFileName = ref('')
  const overallPercent = ref(0)
  const currentPhase = ref('')
  const variantCount = ref(0)
  const skipped = ref(0)
  const startTime = ref(0)
  const dialogOpen = ref(false)
  const details = ref<ImportFileDetail[]>([])
  const errorMessage = ref('')
  const uploadLoadedBytes = ref(0)
  const uploadTotalBytes = ref<number | null>(null)
  const activeBatchRunId = ref<string | null>(null)
  /** The last report on the selection being uploaded (web only; any picker). */
  const webUpload = ref<WebUploadReport | null>(null)
  // The dialog and the shell's completion event both report a finished
  // batch: its unrecognised ClinVar values go into the log once per import.
  let unrankedLogged = false

  const isActive = computed(
    () => phase.value === 'uploading' || phase.value === 'importing' || phase.value === 'finalizing'
  )

  const fileProgress = computed(() =>
    totalFiles.value > 0 ? `${currentFileIndex.value + 1}/${totalFiles.value}` : ''
  )

  function startImport(files: number, batchRunId?: string): void {
    phase.value = 'importing'
    totalFiles.value = files
    currentFileIndex.value = 0
    overallPercent.value = 0
    variantCount.value = 0
    skipped.value = 0
    startTime.value = Date.now()
    details.value = []
    errorMessage.value = ''
    uploadLoadedBytes.value = 0
    uploadTotalBytes.value = null
    activeBatchRunId.value = batchRunId ?? null
    unrankedLogged = false
  }

  function startUpload(files: number): void {
    phase.value = 'uploading'
    totalFiles.value = files
    currentFileIndex.value = 0
    currentFileName.value = ''
    overallPercent.value = 0
    currentPhase.value = 'uploading'
    variantCount.value = 0
    skipped.value = 0
    startTime.value = Date.now()
    details.value = []
    errorMessage.value = ''
    uploadLoadedBytes.value = 0
    uploadTotalBytes.value = null
    activeBatchRunId.value = null
  }

  /** A file selection finished uploading: the next step (review, import) owns the status. */
  function endUpload(): void {
    if (phase.value === 'uploading') reset()
  }

  /** Web: what the upload client reports about the selection it is uploading. */
  function applyWebUpload(report: WebUploadReport): void {
    webUpload.value = report
    const { status } = report
    if (status === 'started') startUpload(report.totalFiles)
    if (status === 'started' || status === 'progress' || status === 'complete') {
      updateUploadProgress(report)
    }
    // The selection is uploaded (from any picker: import, VCF dialog, BED); the next step owns the status.
    const lastFile = report.fileIndex === report.totalFiles - 1
    if ((status === 'complete' && lastFile) || status === 'skipped') endUpload()
    if (status === 'aborted') {
      importComplete({ succeeded: 0, failed: 0, skipped: 0, cancelled: true, details: [] })
    }
    if (status === 'error') importError(report.message ?? 'Upload failed')
  }

  function clearWebUpload(): void {
    webUpload.value = null
  }

  /** Web: abort the running upload. */
  function cancelUpload(): void {
    webUploadLink.cancel()
  }

  /** Web: give back staged uploads that no import used. Paths of desktop files are ignored. */
  function discardUploads(refs: readonly string[]): void {
    webUploadLink.discard(refs)
  }

  webUploadLink.listen(applyWebUpload)

  function isCurrentBatchRun(runId: string): boolean {
    return activeBatchRunId.value === runId
  }

  function clearBatchRun(runId: string): void {
    if (activeBatchRunId.value === runId) activeBatchRunId.value = null
  }

  function updateUploadProgress(data: {
    fileIndex: number
    totalFiles: number
    fileName: string
    loadedBytes: number
    totalBytes: number | null
    percent: number | null
  }): void {
    phase.value = 'uploading'
    currentFileIndex.value = data.fileIndex
    totalFiles.value = data.totalFiles
    currentFileName.value = data.fileName
    uploadLoadedBytes.value = data.loadedBytes
    uploadTotalBytes.value = data.totalBytes
    overallPercent.value = data.percent ?? 0
    currentPhase.value = 'uploading'
  }

  function updateProgress(data: {
    fileIndex: number
    totalFiles: number
    fileName: string
    overallPercent: number
    phase: string
    variantCount: number
    skipped: number
  }): void {
    currentFileIndex.value = data.fileIndex
    totalFiles.value = data.totalFiles
    currentFileName.value = data.fileName
    overallPercent.value = data.overallPercent
    currentPhase.value = data.phase
    variantCount.value = data.variantCount
    skipped.value = data.skipped

    if (data.phase === 'finalizing') {
      phase.value = 'finalizing'
    }
  }

  function fileComplete(detail: ImportFileDetail): void {
    details.value.push(detail)
  }

  function logUnrankedOnce(
    finished: ReadonlyArray<ImportDataReport & { caseName?: string }>
  ): void {
    const affected = finished.some((detail) => importDataNotices(detail).length > 0)
    if (unrankedLogged || !affected) return
    unrankedLogged = true
    logImportDataWarnings(finished)
  }

  function importComplete(result: {
    succeeded: number
    failed: number
    skipped: number
    cancelled: boolean
    details: ImportFileDetail[]
  }): void {
    phase.value = result.cancelled ? 'cancelled' : 'complete'
    details.value = result.details
    logUnrankedOnce(result.details)
    overallPercent.value = 100
  }

  function importError(error: string): void {
    if (isFromOtherDatabase(error)) return // of a dialog that is gone
    phase.value = 'error'
    errorMessage.value = error
  }

  function reset(): void {
    phase.value = 'idle'
    currentFileIndex.value = 0
    totalFiles.value = 0
    currentFileName.value = ''
    overallPercent.value = 0
    currentPhase.value = ''
    variantCount.value = 0
    skipped.value = 0
    startTime.value = 0
    dialogOpen.value = false
    details.value = []
    errorMessage.value = ''
    uploadLoadedBytes.value = 0
    uploadTotalBytes.value = null
    activeBatchRunId.value = null
  }

  return {
    phase,
    currentFileIndex,
    totalFiles,
    currentFileName,
    overallPercent,
    currentPhase,
    variantCount,
    skipped,
    startTime,
    dialogOpen,
    details,
    errorMessage,
    uploadLoadedBytes,
    uploadTotalBytes,
    activeBatchRunId,
    webUpload,
    isActive,
    fileProgress,
    startUpload,
    updateUploadProgress,
    endUpload,
    applyWebUpload,
    clearWebUpload,
    cancelUpload,
    discardUploads,
    startImport,
    isCurrentBatchRun,
    clearBatchRun,
    updateProgress,
    fileComplete,
    importComplete,
    logUnrankedOnce,
    importError,
    reset
  }
})
