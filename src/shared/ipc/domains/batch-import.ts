import type { BatchResult } from '../../types/api'
import type {
  BatchImportStartOptions,
  DuplicateCheckResult,
  DuplicateChoice
} from '../../types/batch-import'
import type { IpcResult } from '../../types/errors'
import type { ZipExtraction } from '../../types/import'

export interface BatchImportDomainContract {
  selectFiles: () => Promise<IpcResult<string[]>>
  selectFolder: () => Promise<IpcResult<string[]>>
  /** `detectBuilds` also reads VCF headers for the build, JSON files for their samples. */
  checkDuplicates: (
    filePaths: string[],
    stripText?: string,
    detectBuilds?: boolean
  ) => Promise<IpcResult<DuplicateCheckResult>>
  /** `fallbackGenomeBuild`: the build for files whose header decides none (always JSON). */
  start: (
    filePaths: string[],
    duplicateStrategy: DuplicateChoice,
    stripText: string | undefined,
    runId: string,
    fallbackGenomeBuild?: string,
    options?: BatchImportStartOptions
  ) => Promise<IpcResult<BatchResult>>
  cancel: () => Promise<IpcResult<void>>
  selectZip: () => Promise<IpcResult<{ filePath: string; isEncrypted: boolean } | null>>
  testZipPassword: (zipPath: string, password: string) => Promise<IpcResult<{ success: boolean }>>
  extractZip: (zipPath: string, password?: string) => Promise<IpcResult<ZipExtraction>>
  cleanupZipTemp: (extractionId: string) => Promise<IpcResult<void>>
}
