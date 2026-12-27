/**
 * Step 3 of the import wizard: one import run at a time, VCF samples or a
 * batch. A run ends once, with whichever comes first of its result, its
 * completion event and a cancellation; anything later of an old run is ignored.
 */
import { hasInjectionContext, inject, onMounted, onUnmounted } from 'vue'
import type {
  BatchCompleteEvent,
  BatchFileCompleteEvent,
  BatchFileDetail,
  BatchProgressEvent,
  BatchResult,
  ProgressUpdate,
  WindowAPI
} from '../../../shared/types/api'
import { IMPORT_MESSAGES } from '../../../shared/config/import.config'
import { formatErrorMessage } from '../../../shared/errors/format-error-message'
import { unwrapIpcResult } from '../../../shared/types/errors'
import {
  batchStoreProgress,
  emptyBatchResult,
  withCaseNames
} from '../components/import/batch-status'
import { logService } from '../services/LogService'
import type { useImportStatusStore } from '../stores/importStatusStore'
import { fileName } from '../utils/file-path'
import { isFromOtherDatabase } from '../utils/ipc-result'
import { isWebRuntime } from '../utils/runtime-mode'
import { stripVueProxies } from '../utils/stripVueProxies'
import type { ImportWizardState } from './useImportWizardState'
import { AppStateKey } from './useAppState'
import { useVcfImportExecution } from './useVcfImportExecution'
import type { useZipImportCleanup } from './useZipImportCleanup'

interface ImportWizardRunOptions {
  api: WindowAPI | undefined
  importStore: ReturnType<typeof useImportStatusStore>
  state: ImportWizardState
  zipCleanup: ReturnType<typeof useZipImportCleanup>
  onImported: (totalImported: number) => void
}

export function useImportWizardRun({
  api,
  importStore,
  state,
  zipCleanup,
  onImported
}: ImportWizardRunOptions): {
  startVcfImport: () => Promise<void>
  startImport: () => Promise<void>
  cancelImport: () => Promise<void>
} {
  const { step, cancelError, summary, cancellationPending } = state
  const { currentIndex, totalFiles, currentFileName, overallPercent, variantCount } = state

  const appState = hasInjectionContext() ? inject(AppStateKey, null) : null
  /** The wizard is gone with its database, so this is all the user hears of the run. */
  const tellStopped = (names: string[]): void =>
    appState?.showSnack(IMPORT_MESSAGES.stoppedBySwitch(names), 'error', { timeout: -1 })

  let importRunGeneration = 0
  let activeBatchRunGeneration: number | null = null
  let activeBatchRunId: string | null = null
  let cancellationRequestedGeneration: number | null = null
  /** What the active batch reported file by file, for a batch that ends without a result. */
  let finishedFiles: BatchFileDetail[] = []
  const batchRunExtractionIds = new Map<string, string>()

  async function cleanupBatchRunExtraction(runId: string, context: string): Promise<void> {
    const extractionId = batchRunExtractionIds.get(runId)
    if (extractionId === undefined) return
    const cleaned = await zipCleanup.cleanupZipExtraction(extractionId, context)
    if (!cleaned) return
    batchRunExtractionIds.delete(runId)
    if (state.zipExtractionId.value === extractionId) state.zipExtractionId.value = ''
  }

  function forgetActiveRun(): void {
    activeBatchRunGeneration = null
    activeBatchRunId = null
    cancellationRequestedGeneration = null
  }

  function beginImportRun(kind: 'vcf' | 'batch'): number {
    importRunGeneration += 1
    forgetActiveRun()
    finishedFiles = []
    if (kind === 'batch') activeBatchRunGeneration = importRunGeneration
    return importRunGeneration
  }

  function isImportTerminal(generation: number): boolean {
    // Not by the store's phase: the shell may have handled the end of the batch first.
    return generation !== importRunGeneration || step.value !== 3
  }

  function isActiveBatchRun(generation: number, runId: string): boolean {
    return (
      !isImportTerminal(generation) &&
      activeBatchRunGeneration === generation &&
      activeBatchRunId === runId
    )
  }

  function completeBatchRun(result: BatchResult): void {
    forgetActiveRun()
    cancelError.value = ''
    summary.value = result
    step.value = 4
    importStore.importComplete(withCaseNames(result))
    if (result.cancelled) onImported(result.succeeded)
  }

  /** A cancelled batch that failed instead of answering: what it did until then. */
  function completeCancelledBatch(error: unknown): void {
    const count = (status: string): number =>
      finishedFiles.filter((file) => file.status === status).length
    completeBatchRun({
      succeeded: count('success'),
      failed: count('failed'),
      skipped: count('skipped'),
      cancelled: true,
      details: finishedFiles
    })
    cancelError.value = formatErrorMessage(error, 'Import failed')
  }

  const { startVcfImport } = useVcfImportExecution({
    api: api!,
    importStore,
    state: {
      filePath: state.vcfFilePath,
      selectedSamples: state.vcfSelectedSamples,
      genomeBuild: state.vcfGenomeBuild,
      caseNames: state.vcfCaseNames,
      fieldProfile: state.fieldProfile,
      step,
      totalFiles,
      currentIndex,
      overallPercent,
      variantCount,
      currentFileName,
      cancelError,
      summary
    },
    authority: {
      begin: () => beginImportRun('vcf'),
      isTerminal: isImportTerminal,
      isCancellationRequested: (generation) => cancellationRequestedGeneration === generation
    },
    onImported,
    onStopped: tellStopped
  })

  async function startImport(): Promise<void> {
    if (importStore.isActive) {
      logService.warn('Import already in progress — cannot start another', 'ImportWizard')
      return
    }

    const generation = beginImportRun('batch')
    const runId = globalThis.crypto.randomUUID()
    activeBatchRunId = runId
    if (state.isZipImport.value && state.zipExtractionId.value !== '') {
      batchRunExtractionIds.set(runId, state.zipExtractionId.value)
    }

    const fileCount = state.fileCount.value
    const { filePaths, samples } = state.sampleChoices.request()
    step.value = 3
    totalFiles.value = fileCount
    currentIndex.value = 0
    overallPercent.value = 0
    variantCount.value = 0
    state.liveProgress.value = {}

    importStore.startImport(fileCount, runId)
    importStore.dialogOpen = true

    try {
      const result = unwrapIpcResult(
        await api!.batchImport.start(
          filePaths,
          state.duplicateStrategy.value,
          state.stripText.value || undefined,
          runId,
          state.batchFallbackBuild.value ?? undefined,
          { fieldProfile: stripVueProxies(state.fieldProfile.value), samples }
        )
      )
      if (!isActiveBatchRun(generation, runId)) return
      completeBatchRun(result)
      void cleanupBatchRunExtraction(runId, 'import completion')
      if (!result.cancelled && result.succeeded > 0) onImported(result.succeeded)
    } catch (err) {
      if (isActiveBatchRun(generation, runId)) {
        if (cancellationRequestedGeneration === generation) {
          completeCancelledBatch(err)
          await cleanupBatchRunExtraction(runId, 'cancelled import termination')
          return
        }
        forgetActiveRun()
        if (isFromOtherDatabase(err)) {
          importStore.reset()
          tellStopped(filePaths.map(fileName))
          return cleanupBatchRunExtraction(runId, 'database switch')
        }
        const message = formatErrorMessage(err, 'Import failed')
        logService.error(`Import failed: ${message}`, 'ImportWizard')
        cancelError.value = ''
        summary.value = { ...emptyBatchResult(), failed: state.fileCount.value }
        step.value = 4
        importStore.importError(message)
      }
      await cleanupBatchRunExtraction(runId, 'import start failure')
    }
  }

  async function cancelImport(): Promise<void> {
    const generation = importRunGeneration
    cancelError.value = ''
    if (cancellationPending.value) return
    cancellationPending.value = true
    try {
      const result = state.isVcfImport.value
        ? await api!.import.cancel()
        : await api!.batchImport.cancel()
      unwrapIpcResult(result)
    } catch (error) {
      if (isImportTerminal(generation)) return
      cancelError.value = formatErrorMessage(error, 'Cancellation failed')
      logService.warn(`Import cancel failed: ${cancelError.value}`, 'ImportWizard')
      return
    } finally {
      cancellationPending.value = false
    }
    if (isImportTerminal(generation)) return
    cancellationRequestedGeneration = generation
  }

  /** Web: one VCF sample's progress comes as the plain `import:progress` event. */
  function onVcfProgress(progress: ProgressUpdate): void {
    if (!state.isVcfImport.value || !importStore.isActive || activeBatchRunGeneration !== null) {
      return
    }
    variantCount.value = progress.count
    const sampleCount = Math.max(state.vcfSelectedSamples.value.length, 1)
    overallPercent.value = Math.max(
      overallPercent.value,
      Math.round(((currentIndex.value + 1) / sampleCount) * 100)
    )
    importStore.updateProgress({
      fileIndex: currentIndex.value,
      totalFiles: totalFiles.value,
      fileName: currentFileName.value,
      overallPercent: overallPercent.value,
      phase: progress.phase,
      skipped: progress.skipped ?? 0,
      variantCount: progress.count
    })
  }

  function onBatchProgress(progress: BatchProgressEvent): void {
    if (progress.runId !== activeBatchRunId) return
    const generation = activeBatchRunGeneration
    if (generation === null || isImportTerminal(generation)) return
    currentIndex.value = progress.currentIndex
    totalFiles.value = progress.totalFiles
    currentFileName.value = progress.currentFileName
    overallPercent.value = progress.overallPercent
    variantCount.value = progress.fileProgress?.count ?? 0
    state.liveProgress.value = progress
    if (importStore.isActive) importStore.updateProgress(batchStoreProgress(progress))
  }

  function onBatchFileComplete(event: BatchFileCompleteEvent): void {
    const { runId, ...file } = event
    if (runId === activeBatchRunId) finishedFiles.push({ ...file, filePath: file.fileName })
  }

  function onBatchComplete(event: BatchCompleteEvent): void {
    if (event.runId !== activeBatchRunId) return
    const generation = activeBatchRunGeneration
    if (generation === null || isImportTerminal(generation)) return
    const { runId, ...result } = event
    completeBatchRun(result)
    void cleanupBatchRunExtraction(runId, 'import completion event')
  }

  let subscriptions: Array<() => void> = []
  onMounted(() => {
    if (api === undefined) return
    subscriptions = [
      ...(isWebRuntime() ? [api.import.onProgress(onVcfProgress)] : []),
      api.batchImport.onProgress(onBatchProgress),
      api.batchImport.onComplete(onBatchComplete),
      api.batchImport.onFileComplete(onBatchFileComplete)
    ]
  })
  onUnmounted(() => {
    for (const unsubscribe of subscriptions) unsubscribe?.()
  })

  return { startVcfImport, startImport, cancelImport }
}
