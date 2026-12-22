/**
 * Import errors that the file causes, not the server: a limit it exceeds, text
 * it cannot hold, a damaged archive. The user can act on them, so they keep
 * their message (none of them carries a path) instead of a generic one.
 */
import { ErrorCode, type SerializableError } from '../../shared/types/errors'

/** By name: importing the classes would load the import pipeline into every caller. */
const FILE_ERRORS = new Set([
  'BedEntryLimitExceededError',
  'DecompressedSizeExceededError',
  'DecompressionRatioExceededError',
  'FormatDetectionLimitError',
  'ImportFieldBudgetError',
  'InvalidBedRowError',
  'JsonRecordLimitError',
  'LineTooLongError',
  'Utf16FileError',
  'VcfHeaderLimitExceededError',
  'VcfResourceLimitError'
])
/** zlib: not gzip data, or cut off. */
const DAMAGED_GZIP = new Set(['Z_DATA_ERROR', 'Z_BUF_ERROR'])
const DAMAGED_GZIP_MESSAGE =
  'The compressed file is damaged or incomplete. Copy or download it again.'

export function importInputError(error: unknown): SerializableError | undefined {
  if (!(error instanceof Error)) return undefined
  if (FILE_ERRORS.has(error.name)) {
    return { code: ErrorCode.VALIDATION, message: error.message, userMessage: error.message }
  }
  if (DAMAGED_GZIP.has(String((error as NodeJS.ErrnoException).code))) {
    return {
      code: ErrorCode.PARSE_ERROR,
      message: error.message,
      userMessage: DAMAGED_GZIP_MESSAGE
    }
  }
  return undefined
}
