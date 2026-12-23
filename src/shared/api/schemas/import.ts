import { z } from 'zod'

import {
  GenomeBuildIdSchema,
  ImportFieldProfileSchema,
  importFilterNumericFields
} from '../../ipc/domains/import-schemas'
import type { ImportFieldProfile } from '../../config/import-fields.config'

export interface ImportVcfOptions {
  selectedSample?: string
  genomeBuild?: string
  fieldProfile?: ImportFieldProfile
}

export interface ImportMultiFileSpec {
  filePath: string
  variantType: string
  caller: string | null
  annotationFormat: string | null
}

export const ImportServerPathArgSchema = z.string().refine((value) => value.trim() !== '')
/** The desktop import's limit (import-schemas.ts); an unbounded name fits no unique index. */
export const ImportCaseNameArgSchema = z
  .string()
  .max(255)
  .refine((value) => value.trim() !== '')
export const ImportVariantTypeArgSchema = z.string().refine((value) => value.trim() !== '')

export const ImportVcfOptionsSchema = z
  .object({
    selectedSample: z.string().optional(),
    genomeBuild: GenomeBuildIdSchema.optional(),
    fieldProfile: ImportFieldProfileSchema.optional()
  })
  .passthrough()

export const ImportFiltersPayloadSchema = z
  .object({
    bedFile: z.string().nullable().optional(),
    passOnly: z.boolean().optional(),
    ...importFilterNumericFields
  })
  .passthrough()

export const ImportMultiFileSpecSchema = z.object({
  filePath: z.string().min(1),
  variantType: z.string().min(1),
  caller: z.unknown().optional(),
  annotationFormat: z.unknown().optional()
})

const ImportMultiFileSpecOpenApiSchema = z.object({
  filePath: z.string().min(1),
  variantType: z.string().min(1),
  caller: z.string().nullable().optional(),
  annotationFormat: z.string().nullable().optional()
})

/** Chosen by the client; the server makes one up when it is left out. */
const ImportRunIdSchema = z.string().min(1).max(128).optional()

export const ImportInvokeBodySchemas = {
  start: z.object({
    args: z.tuple([
      z.string().min(1),
      z.string().min(1),
      ImportVcfOptionsSchema.nullish(),
      ImportRunIdSchema
    ])
  }),
  startMultiFile: z.object({
    args: z.tuple([
      z.string().min(1),
      z.array(ImportMultiFileSpecOpenApiSchema).min(1),
      ImportVcfOptionsSchema.nullish(),
      ImportFiltersPayloadSchema.nullish(),
      ImportRunIdSchema
    ])
  }),
  status: z.object({
    args: z.tuple([z.string().min(1).max(128)])
  })
} as const

export const ImportAcceptedResponseSchema = z.object({
  accepted: z.literal(true),
  runId: z.string()
})
export const ImportUnknownResponseSchema = z.unknown()

export type ImportMultiFileSpecInput = z.infer<typeof ImportMultiFileSpecSchema>
export type ImportFiltersPayload = z.infer<typeof ImportFiltersPayloadSchema>

/** A `genomeBuild` that is present but not an importable build id (the route answers 400). */
export function hasInvalidImportGenomeBuild(vcfOptions: unknown): boolean {
  const genomeBuild = (vcfOptions as { genomeBuild?: unknown } | null | undefined)?.genomeBuild
  return genomeBuild !== undefined && !GenomeBuildIdSchema.safeParse(genomeBuild).success
}

export function normalizeImportVcfOptions(vcfOptions: unknown): ImportVcfOptions | undefined {
  return vcfOptions !== null && typeof vcfOptions === 'object'
    ? {
        selectedSample:
          // Blank means no choice: the first sample.
          typeof (vcfOptions as { selectedSample?: unknown }).selectedSample === 'string'
            ? (vcfOptions as { selectedSample: string }).selectedSample || undefined
            : undefined,
        genomeBuild: GenomeBuildIdSchema.safeParse(
          (vcfOptions as { genomeBuild?: unknown }).genomeBuild
        ).success
          ? (vcfOptions as { genomeBuild: string }).genomeBuild
          : undefined,
        fieldProfile: normalizeImportFieldProfile(
          (vcfOptions as { fieldProfile?: unknown }).fieldProfile
        )
      }
    : undefined
}

/** A valid field profile, or undefined (the import then uses the default profile). */
export function normalizeImportFieldProfile(profile: unknown): ImportFieldProfile | undefined {
  const parsed = ImportFieldProfileSchema.safeParse(profile)
  return parsed.success ? parsed.data : undefined
}

export function normalizeImportMultiFileSpec(input: ImportMultiFileSpecInput): ImportMultiFileSpec {
  return {
    filePath: input.filePath,
    variantType: input.variantType,
    caller: typeof input.caller === 'string' ? input.caller : null,
    annotationFormat: typeof input.annotationFormat === 'string' ? input.annotationFormat : null
  }
}

export function normalizeImportFiltersPayload(filters: unknown): ImportFiltersPayload | undefined {
  if (filters === null || typeof filters !== 'object') return undefined

  const parsed = ImportFiltersPayloadSchema.safeParse(filters)
  return parsed.success ? parsed.data : undefined
}
