/**
 * Step 1 of the import wizard: pick files, a folder or a ZIP archive (with its
 * password), then hand the selection to the VCF preview or the batch review.
 */
import type { ImportSourceMode } from '../components/import/ImportSourceSelector.vue'
import type { WindowAPI } from '../../../shared/types/api'
import { IMPORT_MESSAGES } from '../../../shared/config/import.config'
import { formatErrorMessage } from '../../../shared/errors/format-error-message'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import type { useImportStatusStore } from '../stores/importStatusStore'
import type { ImportWizardState } from './useImportWizardState'
import type { useZipImportCleanup } from './useZipImportCleanup'

interface ImportSourceStepOptions {
  api: WindowAPI | undefined
  importStore: ReturnType<typeof useImportStatusStore>
  state: ImportWizardState
  zipCleanup: ReturnType<typeof useZipImportCleanup>
}

export function useImportSourceStep({
  api,
  importStore,
  state,
  zipCleanup
}: ImportSourceStepOptions): {
  selectSource: (mode: ImportSourceMode) => Promise<void>
  unlockZip: () => Promise<void>
  cancelZip: () => void
  abandonZipImport: (context: string) => void
  startSelection: () => number
} {
  const { zipPassword, zipError, zipUnlocking, sourceSelectionPending } = state
  let sourceFlowGeneration = 0

  function abandonZipImport(context: string): void {
    sourceFlowGeneration += 1
    zipCleanup.abandonZipImport(context)
  }

  /** Files were picked, or another database opened: nothing chosen for the previous ones, of whatever kind, applies to them. */
  function startSelection(): number {
    abandonZipImport('new selection')
    state.resetSelection()
    if (importStore.phase === 'error') importStore.reset()
    return sourceFlowGeneration
  }

  async function pickFiles(mode: Exclude<ImportSourceMode, 'zip'>): Promise<string[]> {
    if (mode === 'files') return unwrapIpcResult(await api!.batchImport.selectFiles())
    if (mode === 'folder') return unwrapIpcResult(await api!.batchImport.selectFolder())
    const path = unwrapIpcResult(await api!.import.selectFile())
    return path === null ? [] : [path]
  }

  async function selectZip(generation: number): Promise<void> {
    const result = unwrapIpcResult(await api!.batchImport.selectZip())
    if (generation !== sourceFlowGeneration || result === null) return
    const selection = startSelection()
    state.zipPath.value = result.filePath
    state.isZipImport.value = true
    if (result.isEncrypted) {
      state.zipPasswordNeeded.value = true
      return
    }
    await extractAndAdvance(result.filePath, selection)
  }

  async function selectSource(mode: ImportSourceMode): Promise<void> {
    if (sourceSelectionPending.value) return
    const generation = sourceFlowGeneration
    sourceSelectionPending.value = true
    state.cancelError.value = ''
    importStore.clearWebUpload()
    try {
      if (mode === 'zip') return await selectZip(generation)
      const filePaths = await pickFiles(mode)
      if (filePaths.length === 0) return
      startSelection()
      state.selectedFilePaths.value = filePaths
      if (filePaths.length === 1 && /\.vcf(\.gz)?$/i.test(filePaths[0])) {
        state.isVcfImport.value = true
        state.vcfFilePath.value = filePaths[0]
        state.step.value = 2
        return
      }
      await zipCleanup.checkDuplicatesAndAdvance(filePaths)
    } catch (err) {
      if (err instanceof Error && err.message === 'Upload cancelled') {
        importStore.clearWebUpload()
        return
      }
      const message = formatErrorMessage(err, 'File selection failed')
      logService.error(`File selection failed: ${message}`, 'ImportWizard')
      importStore.importError(message)
    } finally {
      sourceSelectionPending.value = false
      importStore.endUpload()
    }
  }

  async function extractAndAdvance(path: string, generation: number): Promise<void> {
    const { files, extractionId, ignored } = unwrapIpcResult(
      await api!.batchImport.extractZip(path, zipPassword.value || undefined)
    )
    if (generation !== sourceFlowGeneration || !state.dialog.value) {
      await zipCleanup.cleanupZipExtraction(extractionId, 'stale ZIP extraction completion')
      return
    }
    state.zipExtractionId.value = extractionId
    const ignoredNotice = ignored.count > 0 ? IMPORT_MESSAGES.ignoredFiles(ignored) : ''
    if (files.length === 0) {
      abandonZipImport('empty ZIP extraction')
      throw new Error(`No importable files found in archive. ${ignoredNotice}`.trim())
    }
    state.cancelError.value = ignoredNotice

    state.selectedFilePaths.value = files
    state.zipPasswordNeeded.value = false
    await zipCleanup.checkDuplicatesAndAdvance(files)
  }

  async function unlockZip(): Promise<void> {
    const generation = sourceFlowGeneration
    zipUnlocking.value = true
    zipError.value = ''
    try {
      const { success } = unwrapIpcResult(
        await api!.batchImport.testZipPassword(state.zipPath.value, zipPassword.value)
      )

      if (!success) {
        zipError.value = 'Incorrect password'
        return
      }

      await extractAndAdvance(state.zipPath.value, generation)
    } catch (err) {
      const message = formatErrorMessage(err, 'Could not unlock ZIP archive')
      zipError.value = message
      logService.error(`ZIP unlock failed: ${message}`, 'ImportWizard')
    } finally {
      zipUnlocking.value = false
    }
  }

  function cancelZip(): void {
    abandonZipImport('password prompt cancellation')
  }

  return { selectSource, unlockZip, cancelZip, abandonZipImport, startSelection }
}
