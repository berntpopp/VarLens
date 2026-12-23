import { basename, isAbsolute } from 'node:path'
import { setTimeout } from 'node:timers/promises'

import type { FastifyBaseLogger } from 'fastify'

import { assertNoActiveImport, cancelImport } from '../../../main/ipc/handlers/import-logic'
import {
  cleanupZipTemp,
  extractZip,
  inspectZip,
  testZipPassword
} from '../../../main/ipc/handlers/batch-import-logic'
import {
  checkSessionDuplicates,
  enqueueSessionBatchImport,
  type SessionBatchCallbacks
} from '../../../main/ipc/handlers/batch-import-session'
import { ImportServerPathArgSchema } from '../../../shared/api/schemas/import'
import {
  BatchImportOptionsSchema,
  BatchImportRunIdSchema
} from '../../../shared/ipc/domains/batch-import-schemas'
import type { ZipExtraction } from '../../../shared/types/import'
import { GenomeBuildIdSchema } from '../../../shared/ipc/domains/import-schemas'
import { expandSampleChoices, inspectBatchFiles } from '../../../main/import/batch-utils'
import { batchImportRuns, type BatchImportAccepted } from '../batch-import-runs'
import { recordApiWriteAudit } from '../audit'
import { logThrownError, toThrownWebError } from '../dispatcher-errors'
import type { AuditTarget } from '../security/audit-targets'
import {
  WEB_EVENT_BATCH_IMPORT_COMPLETE,
  WEB_EVENT_BATCH_IMPORT_FAILED,
  WEB_EVENT_BATCH_IMPORT_FILE_COMPLETE,
  WEB_EVENT_BATCH_IMPORT_PROGRESS,
  WEB_EVENT_COHORT_SUMMARY_REBUILT
} from '../web-event-types'
import { serverPathImportDisabled, serverPathImportDisabledResponse } from './server-path-import'
import { jobViewerOf } from './jobs'
import type { DispatcherDeps, OverrideHandler } from './types'
import {
  discardWebUploads,
  holdWebUploads,
  isWebUploadRef,
  resolveWebUploadRef,
  stageExistingFileUpload,
  UploadTooLargeError,
  type StagedUpload
} from './upload-staging'

const AUDIT_RETRY_WAITS_MS = [500, 2000]
const AUDIT_MISSING_MESSAGE =
  'The case was imported, but its audit entry could not be written. Tell your administrator.'

interface ResolvedBatchFile {
  inputPath: string
  storedPath: string
  fileName: string
}

type BatchFileResolution =
  | { ok: true; files: ResolvedBatchFile[] }
  | {
      ok: false
      status: 400 | 403 | 404
      body: { error: string; message: string }
    }

export function buildBatchImportOverrides(): Record<string, OverrideHandler> {
  return {
    'batch-import:checkDuplicates': {
      async handle(args, request, reply, { session }) {
        const [filePaths, stripText, detectBuilds] = args
        if (!Array.isArray(filePaths)) {
          reply.code(400)
          return { error: 'invalid-files', message: 'filePaths must be an array' }
        }

        const resolution = resolveBatchFiles(filePaths, request.session.user?.id)
        if (!resolution.ok) {
          reply.code(resolution.status)
          return resolution.body
        }

        const report = await checkSessionDuplicates(
          session,
          resolution.files.map((file) => ({ filePath: file.inputPath, fileName: file.fileName })),
          typeof stripText === 'string' ? stripText : undefined
        )
        if (detectBuilds !== true) return report
        return {
          ...report,
          files: await inspectBatchFiles(
            report.files,
            resolution.files.map((file) => file.storedPath)
          )
        }
      }
    },

    'batch-import:start': {
      async handle(args, request, reply, deps) {
        const { session, events } = deps
        const [filePaths, duplicateStrategy, stripText, runId, fallbackGenomeBuild, options] = args
        if (!Array.isArray(filePaths)) {
          reply.code(400)
          return { error: 'invalid-files', message: 'filePaths must be an array' }
        }
        const parsedOptions = BatchImportOptionsSchema.safeParse(options ?? undefined)
        if (!parsedOptions.success) {
          reply.code(400)
          return { error: 'invalid-options', message: 'options are invalid' }
        }
        if (duplicateStrategy !== 'skip' && duplicateStrategy !== 'overwrite') {
          reply.code(400)
          return { error: 'invalid-duplicate-strategy', message: 'duplicateStrategy is invalid' }
        }
        const parsedFallback = GenomeBuildIdSchema.optional().safeParse(fallbackGenomeBuild)
        if (!parsedFallback.success) {
          reply.code(400)
          return { error: 'invalid-genome-build', message: 'fallbackGenomeBuild is invalid' }
        }
        const parsedRunId = BatchImportRunIdSchema.safeParse(runId)
        if (!parsedRunId.success) {
          reply.code(400)
          return { error: 'invalid-run-id', message: 'runId is invalid' }
        }

        const resolution = resolveBatchFiles(filePaths, request.session.user?.id)
        if (!resolution.ok) {
          reply.code(resolution.status)
          return resolution.body
        }

        const userId = request.session.user?.id
        const validRunId = parsedRunId.data
        // Only the caller's own runs count: a refusal never reveals that
        // somebody else uses the id.
        if (userId === undefined || batchImportRuns.has(validRunId, userId)) {
          reply.code(400)
          return { error: 'invalid-run-id', message: 'runId is invalid' }
        }
        assertNoActiveImport()
        // Not awaited: the request ends here, the job runs on. A refusal to
        // enqueue (an import is already running) still throws synchronously
        // and is answered as an error.
        const job = enqueueSessionBatchImport({
          files: expandSampleChoices(resolution.files, parsedOptions.data?.samples),
          duplicateStrategy,
          stripText: typeof stripText === 'string' ? stripText : undefined,
          fallbackGenomeBuild: parsedFallback.data,
          runId: validRunId,
          fieldProfile: parsedOptions.data?.fieldProfile,
          session,
          callbacks: webBatchCallbacks(deps, request.log, userId, validRunId)
        })
        batchImportRuns.start(validRunId, userId, job.jobId)
        const releaseUploads = holdWebUploads(resolution.files.map((file) => file.inputPath))
        void job.result.then(
          (result) => {
            releaseUploads(!result.cancelled && result.failed === 0)
            batchImportRuns.complete(validRunId, userId, result)
          },
          (error: unknown) => {
            releaseUploads(false)
            const answer = toThrownWebError(error)
            const { body } = answer
            logThrownError(request.log, error, answer, 'batch import')
            batchImportRuns.fail(validRunId, userId, body)
            events.publish(userId, WEB_EVENT_BATCH_IMPORT_FAILED, {
              runId: validRunId,
              jobId: job.jobId,
              error: body
            })
          }
        )
        const accepted: BatchImportAccepted = {
          accepted: true,
          jobId: job.jobId,
          runId: validRunId
        }
        return accepted
      }
    },

    // Web only: where a run stands, for a client that reconnected, reloaded
    // or missed the completion event. Owner-checked inside the registry.
    'batch-import:status': {
      handle(args, request, reply) {
        const parsedRunId = BatchImportRunIdSchema.safeParse(args[0])
        const user = request.session.user
        if (!parsedRunId.success || user === undefined) {
          reply.code(400)
          return { error: 'invalid-run-id', message: 'runId is invalid' }
        }
        return batchImportRuns.status(parsedRunId.data, {
          userId: user.id,
          isAdmin: user.role === 'admin'
        })
      }
    },

    'batch-import:cancel': {
      async handle(_args, request, _reply, { jobs }) {
        // Owner-checked (see import:cancel): 403 for another user's batch.
        if (jobs === undefined) return
        const cancelled = await jobs.registry.cancelActive(jobViewerOf(request), [
          'import_batch',
          'import_single'
        ])
        if (cancelled > 0) cancelImport()
      }
    },

    'batch-import:extractZip': {
      async handle(args, request, reply) {
        const [zipPath, password] = args
        const validatedZipPath = ImportServerPathArgSchema.safeParse(zipPath)
        if (!validatedZipPath.success) {
          reply.code(400)
          return { error: 'invalid-zip-path', message: 'zipPath must be a file path' }
        }

        if (isWebUploadRef(validatedZipPath.data)) {
          const result = await extractWebUploadZip(
            validatedZipPath.data,
            request.session.user?.id,
            typeof password === 'string' ? password : undefined
          ).catch((error: unknown) => {
            if (!(error instanceof UploadTooLargeError)) throw error
            reply.code(413)
            return { error: error.code, message: error.message }
          })
          if (result === null) {
            reply.code(404)
            return {
              error: 'upload-not-found',
              message: 'Uploaded ZIP file is no longer available'
            }
          }
          return result
        }

        if (serverPathImportDisabled() || !isAbsolute(validatedZipPath.data)) {
          reply.code(serverPathImportDisabled() ? 403 : 400)
          return serverPathImportDisabled()
            ? serverPathImportDisabledResponse()
            : { error: 'invalid-zip-path', message: 'zipPath must be an absolute path' }
        }
        return await extractZip(
          validatedZipPath.data,
          typeof password === 'string' ? password : undefined
        )
      }
    },

    // Web half of desktop `selectZip`: the browser uploads the archive, then
    // asks whether it is encrypted (shared inspectZip, P-08).
    'batch-import:inspectZip': {
      async handle(args, request, reply) {
        const [zipRef] = args
        const validated = ImportServerPathArgSchema.safeParse(zipRef)
        if (!validated.success || !isWebUploadRef(validated.data)) {
          reply.code(400)
          return { error: 'invalid-zip-ref', message: 'zipRef must be an upload ref' }
        }
        const upload = resolveUploadedFile(validated.data, request.session.user?.id)
        if (upload === null) {
          reply.code(404)
          return { error: 'upload-not-found', message: 'Uploaded ZIP file is no longer available' }
        }
        return await inspectZip(upload.storedPath)
      }
    },

    'batch-import:testZipPassword': {
      handle(args, request, reply) {
        const [zipPath, password] = args
        const validatedZipPath = ImportServerPathArgSchema.safeParse(zipPath)
        if (!validatedZipPath.success) {
          reply.code(400)
          return { error: 'invalid-zip-path', message: 'zipPath must be a file path' }
        }

        if (isWebUploadRef(validatedZipPath.data)) {
          const upload = resolveUploadedFile(validatedZipPath.data, request.session.user?.id)
          if (upload === null) {
            reply.code(404)
            return {
              error: 'upload-not-found',
              message: 'Uploaded ZIP file is no longer available'
            }
          }
          return testZipPassword(upload.storedPath, typeof password === 'string' ? password : '')
        }

        if (serverPathImportDisabled() || !isAbsolute(validatedZipPath.data)) {
          reply.code(serverPathImportDisabled() ? 403 : 400)
          return serverPathImportDisabled()
            ? serverPathImportDisabledResponse()
            : { error: 'invalid-zip-path', message: 'zipPath must be an absolute path' }
        }
        return testZipPassword(validatedZipPath.data, typeof password === 'string' ? password : '')
      }
    },

    'batch-import:cleanupZipTemp': {
      handle(args, _request, reply) {
        const [extractionId] = args
        if (typeof extractionId !== 'string' || extractionId.length === 0) {
          reply.code(400)
          return { error: 'invalid-extraction-id', message: 'extractionId is required' }
        }
        cleanupZipTemp(extractionId)
      }
    }
  }
}

function resolveUploadedFile(value: string, userId: number | undefined): ResolvedBatchFile | null {
  if (userId === undefined) return null
  const upload = resolveWebUploadRef(value, userId)
  if (upload === null) return null
  return {
    inputPath: upload.ref,
    storedPath: upload.storedPath,
    fileName: upload.originalName
  }
}

async function extractWebUploadZip(
  zipRef: string,
  userId: number | undefined,
  password: string | undefined
): Promise<ZipExtraction | null> {
  const upload = resolveUploadedFile(zipRef, userId)
  if (upload === null || userId === undefined) return null

  const result = await extractZip(upload.storedPath, password)
  const stagedFiles: StagedUpload[] = []
  try {
    for (const filePath of result.files) {
      stagedFiles.push(
        await stageExistingFileUpload({
          userId,
          originalName: basename(filePath),
          sourcePath: filePath
        })
      )
    }
    // The archive is fully re-staged as individual files: retire the ZIP itself.
    holdWebUploads([zipRef])()
    return {
      files: stagedFiles.map((file) => file.ref),
      errors: result.errors,
      ignored: result.ignored,
      extractionId: result.extractionId
    }
  } catch (error) {
    // Refused part-way (per-user staged bytes cap): leave none of its files behind.
    discardWebUploads(stagedFiles)
    throw error
  } finally {
    cleanupZipTemp(result.extractionId)
  }
}

function resolveBatchFiles(values: unknown[], userId: number | undefined): BatchFileResolution {
  const resolved: ResolvedBatchFile[] = []
  for (const raw of values) {
    const parsed = ImportServerPathArgSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        body: { error: 'invalid-file-path', message: 'filePath must be a file path' }
      }
    }

    if (isWebUploadRef(parsed.data)) {
      const upload = resolveUploadedFile(parsed.data, userId)
      if (upload === null) {
        return {
          ok: false,
          status: 404,
          body: { error: 'upload-not-found', message: 'Uploaded file is no longer available' }
        }
      }
      resolved.push(upload)
      continue
    }

    if (serverPathImportDisabled() || !isAbsolute(parsed.data)) {
      return {
        ok: false,
        status: serverPathImportDisabled() ? 403 : 400,
        body: serverPathImportDisabled()
          ? serverPathImportDisabledResponse()
          : { error: 'invalid-file-path', message: 'filePath must be an absolute path' }
      }
    }
    resolved.push({
      inputPath: parsed.data,
      storedPath: parsed.data,
      fileName: basename(parsed.data) || 'unknown'
    })
  }
  return { ok: true, files: resolved }
}

/**
 * The audit row of one imported case. The import worker has published the case
 * by now, so a row that cannot be written is tried again and then reported to
 * the user as the file's error. A replaced case has its own row in any case:
 * it is written in the transaction that swaps the two.
 */
async function recordImportedCase(
  deps: DispatcherDeps,
  log: Pick<FastifyBaseLogger, 'error'>,
  target: AuditTarget
): Promise<string | undefined> {
  for (const waitMs of [...AUDIT_RETRY_WAITS_MS, undefined]) {
    try {
      await recordApiWriteAudit(deps, { key: 'batch-import:start', target })
      return undefined
    } catch (err) {
      log.error({ err, ...target }, 'batch import: audit row could not be written')
    }
    if (waitMs !== undefined) await setTimeout(waitMs)
  }
  return AUDIT_MISSING_MESSAGE
}

/**
 * Per-user SSE wiring for the shared session batch (runId lets the client match
 * its run), plus one audit row per imported case.
 */
function webBatchCallbacks(
  deps: DispatcherDeps,
  log: FastifyBaseLogger,
  userId: number,
  runId: string
): SessionBatchCallbacks {
  const { events } = deps
  return {
    onCohortStale: (data) => events.publish(userId, WEB_EVENT_COHORT_SUMMARY_REBUILT, data),
    onProgress: (progress) =>
      events.publish(userId, WEB_EVENT_BATCH_IMPORT_PROGRESS, { ...progress, runId }),
    onFileComplete: (event) =>
      events.publish(userId, WEB_EVENT_BATCH_IMPORT_FILE_COMPLETE, { ...event, runId }),
    onImported: ({ caseId, replacedCaseId }) =>
      recordImportedCase(deps, log, { case_id: caseId, replaced_case_id: replacedCaseId }),
    describeFailure: (error) => {
      const answer = toThrownWebError(error)
      logThrownError(log, error, answer, 'batch import: file')
      return answer.body.userMessage
    },
    onComplete: (result) =>
      events.publish(userId, WEB_EVENT_BATCH_IMPORT_COMPLETE, { ...result, runId })
  }
}
