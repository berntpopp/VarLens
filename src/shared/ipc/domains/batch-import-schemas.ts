import { z } from 'zod'
import type { DuplicateChoice } from '../../types/api'
import { JSON_SAMPLE_LIMITS } from '../../config/import.config'
import { MAX_CASE_NAME_LENGTH } from '../../utils/case-name'
import { GenomeBuildIdSchema, ImportFieldProfileSchema } from './import-schemas'

/**
 * Batch-import IPC payload schemas. Used by
 * src/main/ipc/handlers/batch-import.ts via safeParse before any file path
 * is read or forwarded to the import worker.
 *
 * File-path validation against the dialog-enrolled allowlist happens
 * separately in the handler (`isStrictlyEnrolledPath`); these schemas only
 * assert shape and primitive bounds, mirroring import-schemas.ts.
 */
const nonBlankString = (maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .refine((value) => value.trim().length > 0, {
      message: 'Required'
    })

const NonBlankFilePathSchema = nonBlankString(4096)
const StripTextSchema = z.string().max(255).optional()
const ZipPasswordSchema = z.string().max(1024)
export const BatchImportRunIdSchema = nonBlankString(128)

/** Keep in sync with `DuplicateChoice` in src/shared/types/api.ts. */
const DuplicateChoiceSchema: z.ZodType<DuplicateChoice> = z.enum(['skip', 'overwrite'])

export const BatchImportCheckDuplicatesParamsSchema = z.tuple([
  z.array(NonBlankFilePathSchema).max(5000),
  StripTextSchema,
  z.boolean().optional()
])

const BatchSampleChoiceSchema = z
  .object({
    filePath: NonBlankFilePathSchema,
    // May be blank: a file can hold a sample without a name.
    sample: z.string().max(JSON_SAMPLE_LIMITS.nameBytes),
    caseName: nonBlankString(MAX_CASE_NAME_LENGTH)
  })
  .strict()

export const BatchImportOptionsSchema = z
  .object({
    fieldProfile: ImportFieldProfileSchema.optional(),
    samples: z.array(BatchSampleChoiceSchema).max(JSON_SAMPLE_LIMITS.count).optional()
  })
  .strict()
  .optional()

export const BatchImportStartParamsSchema = z.tuple([
  z.array(NonBlankFilePathSchema).max(5000),
  DuplicateChoiceSchema,
  StripTextSchema,
  BatchImportRunIdSchema,
  GenomeBuildIdSchema.optional(),
  BatchImportOptionsSchema
])

export const BatchImportTestZipPasswordParamsSchema = z.tuple([
  NonBlankFilePathSchema,
  ZipPasswordSchema
])

export const BatchImportExtractZipParamsSchema = z.tuple([
  NonBlankFilePathSchema,
  ZipPasswordSchema.optional()
])

export const BatchImportCleanupZipParamsSchema = z.tuple([nonBlankString(128)])
