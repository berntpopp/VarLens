import { isAbsolute } from 'node:path'

import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify'

import {
  cancelImport,
  getVcfMultiPreview,
  getVcfPreview,
  startImport,
  startMultiFileImport,
  type MultiFileImportFileResult
} from '../../../main/ipc/handlers/import-logic'
import {
  ImportCaseNameArgSchema,
  ImportMultiFileSpecSchema,
  ImportServerPathArgSchema,
  ImportVariantTypeArgSchema,
  hasInvalidImportGenomeBuild,
  normalizeImportFiltersPayload,
  normalizeImportMultiFileSpec,
  normalizeImportFieldProfile,
  normalizeImportVcfOptions
} from '../../../shared/api/schemas/import'
import { getJsonFieldPreview } from '../../../main/import/json-preview'
import type { MultiFileImportSpec } from '../../../shared/types/api'
import { logThrownError, toThrownWebError } from '../dispatcher-errors'
import { importRuns } from '../web-runs'
import { acceptImport } from './accept-import'
import { runStatusHandler } from './accept-run'
import { serverPathImportDisabled, serverPathImportDisabledResponse } from './server-path-import'
import { jobViewerOf } from './jobs'
import type { OverrideHandler } from './types'
import {
  isWebUploadRef,
  replaceWebUploadPathWithRef,
  resolveWebUploadPath,
  resolveWebUploadRef
} from './upload-staging'

export function buildImportOverrides(): Record<string, OverrideHandler> {
  return {
    'import:jsonPreview': {
      async handle(args, request, reply) {
        const file = requireImportFile(args[0], request, reply)
        if ('refusal' in file) return file.refusal
        return await getJsonFieldPreview(file.path)
      }
    },

    'import:vcfPreview': {
      async handle(args, request, reply) {
        const file = requireImportFile(args[0], request, reply)
        if ('refusal' in file) return file.refusal

        const preview = (await getVcfPreview(file.path)) as { filePath?: string }
        return { ...preview, filePath: file.ref ?? file.path }
      }
    },

    'import:vcfMultiPreview': {
      async handle(args, request, reply) {
        const [filePaths] = args
        if (!Array.isArray(filePaths) || filePaths.length === 0) {
          reply.code(400)
          return { error: 'invalid-file-paths', message: 'filePaths must be a non-empty array' }
        }

        const resolvedPaths: string[] = []
        const pathToRef = new Map<string, string>()
        for (const raw of filePaths) {
          const file = requireImportFile(raw, request, reply)
          if ('refusal' in file) return file.refusal
          resolvedPaths.push(file.path)
          if (file.ref !== null) pathToRef.set(file.path, file.ref)
        }

        const preview = (await getVcfMultiPreview(resolvedPaths)) as {
          files: Array<{ filePath: string }>
          siblingBedFiles: string[]
        }
        return {
          ...preview,
          files: preview.files.map((file) => replaceWebUploadPathWithRef(file, pathToRef)),
          siblingBedFiles: []
        }
      }
    },

    'import:start': {
      async handle(args, request, reply, deps) {
        const [filePath, caseName, vcfOptions, runId] = args
        if (invalidFieldProfile(vcfOptions)) {
          reply.code(400)
          return { error: 'invalid-field-profile', message: 'vcfOptions.fieldProfile is invalid' }
        }
        const validatedCaseName = ImportCaseNameArgSchema.safeParse(caseName)
        if (!validatedCaseName.success) {
          reply.code(400)
          return { error: 'invalid-case-name', message: 'caseName must be 1 to 255 characters' }
        }
        if (hasInvalidImportGenomeBuild(vcfOptions)) {
          reply.code(400)
          return { error: 'invalid-genome-build', message: 'genomeBuild is invalid' }
        }
        const file = requireImportFile(filePath, request, reply)
        if ('refusal' in file) return file.refusal

        return acceptImport(
          {
            key: 'import:start',
            runId,
            uploads: [file.ref],
            run: (callbacks) =>
              startImport(
                file.path,
                validatedCaseName.data,
                normalizeImportVcfOptions(vcfOptions),
                () => deps.session,
                callbacks
              ),
            outcomeOf: ({ caseId }) => (caseId === 0 ? 'cancelled' : 'completed'),
            toAnswer: (result) => result
          },
          request,
          reply,
          deps
        )
      }
    },

    'import:startMultiFile': {
      async handle(args, request, reply, deps) {
        const [caseName, files, vcfOptions, filters, runId] = args
        if (invalidFieldProfile(vcfOptions)) {
          reply.code(400)
          return { error: 'invalid-field-profile', message: 'vcfOptions.fieldProfile is invalid' }
        }
        const validatedCaseName = ImportCaseNameArgSchema.safeParse(caseName)
        if (!validatedCaseName.success) {
          reply.code(400)
          return { error: 'invalid-case-name', message: 'caseName must be 1 to 255 characters' }
        }
        if (hasInvalidImportGenomeBuild(vcfOptions)) {
          reply.code(400)
          return { error: 'invalid-genome-build', message: 'genomeBuild is invalid' }
        }
        const validatedFiles = ImportMultiFileSpecSchema.array().min(1).safeParse(files)
        if (!validatedFiles.success) {
          reply.code(400)
          return { error: 'invalid-files', message: 'files must be a non-empty array' }
        }

        const normalizedFiles: MultiFileImportSpec[] = []
        const pathToRef = new Map<string, string>()
        for (const raw of validatedFiles.data) {
          const file = requireImportFile(raw.filePath, request, reply)
          if ('refusal' in file) return file.refusal
          const validatedVariantType = ImportVariantTypeArgSchema.safeParse(raw.variantType)
          if (!validatedVariantType.success) {
            reply.code(400)
            return { error: 'invalid-variant-type', message: 'variantType is required' }
          }
          normalizedFiles.push(
            normalizeImportMultiFileSpec({
              ...raw,
              filePath: file.path,
              variantType: validatedVariantType.data
            })
          )
          if (file.ref !== null) pathToRef.set(file.path, file.ref)
        }

        if (hasRawBedFilterPath(filters)) {
          reply.code(403)
          return serverPathImportDisabledResponse()
        }
        const resolvedFilters = resolveFilterUploadRefs(filters, request.session.user?.id)
        if (resolvedFilters === null) {
          reply.code(404)
          return { error: 'upload-not-found', message: 'Uploaded BED file is no longer available' }
        }
        if (
          resolvedFilters !== undefined &&
          typeof resolvedFilters.bedFile === 'string' &&
          !isAbsolute(resolvedFilters.bedFile)
        ) {
          reply.code(403)
          return serverPathImportDisabledResponse()
        }

        const normalizedFilters = normalizeImportFiltersPayload(resolvedFilters)
        if (filters !== undefined && filters !== null && normalizedFilters === undefined) {
          reply.code(400)
          return {
            error: 'invalid-filters',
            message: 'filters must match the import filter schema'
          }
        }

        return acceptImport(
          {
            key: 'import:startMultiFile',
            runId,
            uploads: [
              ...pathToRef.values(),
              (filters as { bedFile?: unknown } | null | undefined)?.bedFile
            ],
            run: (callbacks) =>
              startMultiFileImport(
                validatedCaseName.data,
                normalizedFiles,
                normalizeImportVcfOptions(vcfOptions),
                () => deps.session,
                () => {
                  throw new Error('SQLite database is not available in web mode')
                },
                callbacks,
                normalizedFilters
              ),
            outcomeOf: ({ caseId, files: imported }) => {
              // A file a cancel kept from being imported is not listed.
              const cancelled = imported.length < normalizedFiles.length
              if (caseId === 0) return cancelled ? 'cancelled' : 'failed'
              const failed = imported.some((file) => file.error !== undefined)
              return cancelled || failed ? 'partial' : 'completed'
            },
            toAnswer: (result) => ({
              ...result,
              files: result.files.map((file) =>
                replaceWebUploadPathWithRef(withoutRawError(file, request.log), pathToRef)
              )
            })
          },
          request,
          reply,
          deps
        )
      }
    },

    // Web only: where a run stands, for a client that reconnected or missed the event.
    'import:status': runStatusHandler(importRuns),

    'import:cancel': {
      async handle(_args, request, _reply, { jobs }) {
        // Owner-checked: imports are single-flight per process, so the old
        // process-wide cancelImport() let any user stop another user's run.
        // The registry throws ForbiddenError (403) for someone else's import.
        if (jobs === undefined) return
        const cancelled = await jobs.registry.cancelActive(jobViewerOf(request), ['import_single'])
        if (cancelled > 0) cancelImport()
      }
    }
  }
}

interface ImportFile {
  path: string
  /** Set for an uploaded file: what the client calls it. */
  ref: string | null
}

/** The file a request names, or the body of the refusal (status already set on `reply`). */
function requireImportFile(
  raw: unknown,
  request: FastifyRequest,
  reply: FastifyReply
): ImportFile | { refusal: { error: string; message: string } } {
  const parsed = ImportServerPathArgSchema.safeParse(raw)
  if (!parsed.success) {
    reply.code(400)
    return {
      refusal: { error: 'invalid-file-path', message: 'filePath must be a non-empty string' }
    }
  }
  const file = resolveImportPath(parsed.data, request.session.user?.id)
  if (file !== null) return file
  if (isWebUploadRef(parsed.data)) {
    reply.code(404)
    return {
      refusal: { error: 'upload-not-found', message: 'Uploaded file is no longer available' }
    }
  }
  reply.code(403)
  return { refusal: serverPathImportDisabledResponse() }
}

/** An error that is not written for the user goes to the log; the browser gets the general one. */
function withoutRawError(
  { errorCode, ...file }: MultiFileImportFileResult,
  log: FastifyBaseLogger
): MultiFileImportFileResult {
  if (file.error === undefined || errorCode !== undefined) return file
  const error = new Error(file.error)
  const answer = toThrownWebError(error)
  logThrownError(log, error, answer, 'import: file')
  return { ...file, error: answer.body.userMessage }
}

function resolveImportPath(value: string, userId: number | undefined): ImportFile | null {
  if (isWebUploadRef(value)) {
    if (userId === undefined) return null
    const upload = resolveWebUploadRef(value, userId)
    return upload === null ? null : { path: upload.storedPath, ref: upload.ref }
  }

  if (serverPathImportDisabled() || !isAbsolute(value)) return null
  return { path: value, ref: null }
}

function resolveFilterUploadRefs(
  filters: unknown,
  userId: number | undefined
): Record<string, unknown> | undefined | null {
  if (filters === undefined || filters === null) return undefined
  if (typeof filters !== 'object') return filters as Record<string, unknown>
  const raw = filters as Record<string, unknown>
  if (typeof raw.bedFile !== 'string' || !isWebUploadRef(raw.bedFile)) return raw
  if (userId === undefined) return null
  const resolved = resolveWebUploadPath(raw.bedFile, userId)
  if (resolved === null) return null
  return { ...raw, bedFile: resolved }
}

function hasRawBedFilterPath(filters: unknown): boolean {
  if (filters === null || typeof filters !== 'object') return false
  const bedFile = (filters as Record<string, unknown>).bedFile
  return typeof bedFile === 'string' && !isWebUploadRef(bedFile)
}

/** A field profile was sent but does not parse: refuse rather than import with the default. */
function invalidFieldProfile(vcfOptions: unknown): boolean {
  const profile = (vcfOptions as { fieldProfile?: unknown } | null | undefined)?.fieldProfile
  return profile !== undefined && normalizeImportFieldProfile(profile) === undefined
}
