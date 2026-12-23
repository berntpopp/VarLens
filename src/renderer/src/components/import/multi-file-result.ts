/** What the answer to a multi-file VCF import means for the files the user chose. */
import type { MultiFileImportResult, MultiFileImportSpec } from '../../../../shared/types/api'
import { CANCELLED_IMPORT_COPY } from '../../config/importConfig'
import { fileName } from '../../utils/file-path'

/**
 * The result with every requested file: one it does not name was not imported
 * because of a cancel. Throws the text for the user when there is no case.
 */
export function completeMultiFileResult(
  result: MultiFileImportResult,
  specs: MultiFileImportSpec[]
): MultiFileImportResult {
  const cancelled = result.files.length < specs.length
  if (result.caseId === 0) {
    if (cancelled) throw new Error(CANCELLED_IMPORT_COPY.noCase)
    const reasons = result.files.map((file) => `${fileName(file.filePath)}: ${file.error}`)
    throw new Error(`No file could be imported. ${reasons.join('; ')}`)
  }
  if (!cancelled) return result
  const named = new Set(result.files.map((file) => file.filePath))
  const missing = specs
    .filter((spec) => !named.has(spec.filePath))
    .map(({ filePath, variantType }) => ({
      filePath,
      variantType,
      variantCount: 0,
      error: CANCELLED_IMPORT_COPY.reason
    }))
  return { ...result, files: [...result.files, ...missing] }
}
