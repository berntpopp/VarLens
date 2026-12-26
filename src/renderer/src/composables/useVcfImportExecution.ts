import type { Ref } from 'vue'
import { stripVueProxies } from '../utils/stripVueProxies'
import type { ImportFieldProfile } from '../../../shared/config/import-fields.config'
import type { BatchFileDetail, BatchResult, WindowAPI } from '../../../shared/types/api'
import { formatErrorMessage } from '../../../shared/errors/format-error-message'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import { isFromOtherDatabase } from '../utils/ipc-result'

interface ImportRunStore {
  isActive: boolean
  dialogOpen: boolean
  startImport(files: number): void
  importComplete(result: {
    succeeded: number
    failed: number
    skipped: number
    cancelled: boolean
    details: Array<BatchFileDetail & { caseName: string }>
  }): void
  importError(message: string): void
  reset(): void
}

interface VcfImportExecutionState {
  filePath: Ref<string>
  selectedSamples: Ref<string[]>
  /** Confirmed in the preview step (GenomeBuildField.validate) before import starts. */
  genomeBuild: Ref<string | null>
  caseNames: Ref<Map<string, string>>
  /** Where annotation fields without a column go. */
  fieldProfile: Ref<ImportFieldProfile>
  step: Ref<number>
  totalFiles: Ref<number>
  currentIndex: Ref<number>
  overallPercent: Ref<number>
  variantCount: Ref<number>
  currentFileName: Ref<string>
  cancelError: Ref<string>
  summary: Ref<BatchResult>
}

interface VcfImportRunAuthority {
  begin(): number
  isTerminal(generation: number): boolean
  isCancellationRequested(generation: number): boolean
}

interface UseVcfImportExecutionOptions {
  api: WindowAPI
  importStore: ImportRunStore
  state: VcfImportExecutionState
  authority: VcfImportRunAuthority
  onImported(totalImported: number): void
  /** Another database was opened: these were not imported, or the last answer is missing. */
  onStopped(caseNames: string[]): void
}

export function useVcfImportExecution({
  api,
  importStore,
  state,
  authority,
  onImported,
  onStopped
}: UseVcfImportExecutionOptions): { startVcfImport: () => Promise<void> } {
  const describe = (sample: string): BatchFileDetail & { caseName: string } => {
    const caseName = state.caseNames.value.get(sample) ?? sample
    return {
      filePath: state.filePath.value,
      fileName: caseName,
      caseName,
      status: 'cancelled'
    }
  }

  async function startVcfImport(): Promise<void> {
    if (importStore.isActive) {
      logService.warn('Import already in progress — cannot start another', 'ImportWizard')
      return
    }

    const generation = authority.begin()
    state.step.value = 3
    state.totalFiles.value = state.selectedSamples.value.length
    state.currentIndex.value = 0
    state.overallPercent.value = 0
    state.variantCount.value = 0
    importStore.startImport(state.selectedSamples.value.length)
    importStore.dialogOpen = true

    const results: BatchResult = {
      succeeded: 0,
      failed: 0,
      skipped: 0,
      cancelled: false,
      details: []
    }

    try {
      for (let index = 0; index < state.selectedSamples.value.length; index++) {
        if (authority.isTerminal(generation)) return
        // What was imported before the cancel stays; no further sample starts.
        results.cancelled ||= authority.isCancellationRequested(generation)
        if (results.cancelled) break

        const sample = state.selectedSamples.value[index]
        const detail = describe(sample)
        const { caseName } = detail
        state.currentIndex.value = index
        state.currentFileName.value = caseName
        state.overallPercent.value = Math.round(
          ((index + 1) / state.selectedSamples.value.length) * 100
        )

        try {
          const result = unwrapIpcResult(
            await api.import.start(state.filePath.value, caseName, {
              selectedSample: sample,
              genomeBuild: state.genomeBuild.value ?? undefined,
              fieldProfile: stripVueProxies(state.fieldProfile.value)
            })
          )
          if (authority.isTerminal(generation)) return
          // Cancelled in the wizard, from Background tasks, by an admin or at
          // shutdown. No case was made unless the cancel came too late.
          results.cancelled = result.cancelled === true || result.caseId === 0
          if (result.caseId === 0) break

          results.succeeded += 1
          results.details.push({
            ...detail,
            status: 'success',
            variantCount: result.variantCount,
            // Data warnings (unranked ClinVar, gnomAD AF range) for the summary.
            unrankedClinvar: result.unrankedClinvar,
            afOutOfRange: result.afOutOfRange,
            csqAmbiguousSites: result.csqAmbiguousSites,
            warnings: result.warnings
          })
        } catch (error) {
          if (authority.isTerminal(generation)) return
          if (isFromOtherDatabase(error)) throw error // the next one would go there
          results.failed += 1
          results.details.push({
            ...detail,
            status: 'failed',
            error: formatErrorMessage(error, 'VCF import failed')
          })
        }
      }

      results.cancelled ||= authority.isCancellationRequested(generation)
      const notStarted = state.selectedSamples.value.slice(results.details.length)
      results.details.push(...notStarted.map(describe))
      state.cancelError.value = ''
      state.summary.value = results
      state.step.value = 4
      importStore.importComplete({
        ...results,
        details: results.details.map((detail) => ({
          ...detail,
          caseName: detail.caseName ?? detail.fileName
        }))
      })
      if (results.succeeded > 0 || results.cancelled) onImported(results.succeeded)
    } catch (error) {
      if (authority.isTerminal(generation)) return
      if (isFromOtherDatabase(error)) {
        importStore.reset()
        const rest = state.selectedSamples.value.slice(results.details.length)
        return onStopped(rest.map((sample) => describe(sample).caseName))
      }
      const message = formatErrorMessage(error, 'VCF import failed')
      logService.error(`VCF import failed: ${message}`, 'ImportWizard')
      state.cancelError.value = ''
      state.summary.value = {
        succeeded: 0,
        failed: state.selectedSamples.value.length,
        skipped: 0,
        cancelled: false,
        details: []
      }
      state.step.value = 4
      importStore.importError(message)
    }
  }

  return { startVcfImport }
}
