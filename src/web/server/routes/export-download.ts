/**
 * Web export delivery: prepare (POST) → signed single-use download (GET).
 *
 *   1. `POST /api/export/prepareDownload` (dispatcher override, analyst+,
 *      CSRF-gated like every POST) validates an ExportArtifactRequest and
 *      returns `{ downloadPath, expiresAt }` holding a short-lived signed
 *      grant (downloads/download-grants.ts explains the choice), plus the row
 *      counts when Excel's row limit will cut an XLSX.
 *   2. The SPA navigates a hidden `<a download>` to `GET /api/download/:token`.
 *      The route redeems the grant for the session user, re-checks the role,
 *      audits the export and streams the artifact (CSV / XLSX / BED) as an
 *      attachment. The browser's download manager consumes the stream, so a
 *      large export never sits in page or server memory.
 *
 * Progress is pushed to the requesting user as `export:progress` SSE events.
 * A client abort destroys the response stream, which returns the row
 * iterator and releases its pooled Postgres client.
 */
import { Readable } from 'node:stream'

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { ErrorCode, type SerializableError } from '../../../shared/types/errors'
import { MAX_XLSX_DATA_ROWS } from '../../../shared/export/xlsx-stream'
import type { ExportProgress } from '../../../shared/ipc/domains/export'
import { recordApiReadAudit } from '../audit'
import type { AuditTarget } from '../security/audit-targets'
import { DownloadGrantRegistry } from '../downloads/download-grants'
import {
  countXlsxRows,
  type ExportArtifactRequest,
  ExportArtifactRequestSchema,
  openExportArtifact,
  type PreparedExportArtifact
} from '../downloads/export-artifacts'
import { requireOperation } from '../security/secure'
import type { DispatcherDeps, OverrideHandler } from './types'

export const DOWNLOAD_ROUTE = '/api/download/:token'
const PROGRESS_INTERVAL_MS = 250
export const MAX_ACTIVE_DOWNLOADS = 4
export const MAX_ACTIVE_DOWNLOADS_PER_USER = 2

let activeDownloads = 0
const activeDownloadsByUser = new Map<number, number>()

export function isDownloadLimitReached(userId: number): boolean {
  if (activeDownloads >= MAX_ACTIVE_DOWNLOADS) return true
  const count = activeDownloadsByUser.get(userId) ?? 0
  return count >= MAX_ACTIVE_DOWNLOADS_PER_USER
}

export function resetActiveDownloadsForTesting(): void {
  activeDownloads = 0
  activeDownloadsByUser.clear()
}

let defaultGrants: DownloadGrantRegistry<PreparedExportArtifact> | null = null

export function downloadGrants(
  deps: DispatcherDeps
): DownloadGrantRegistry<PreparedExportArtifact> {
  if (deps.downloadGrants !== undefined) return deps.downloadGrants
  defaultGrants ??= new DownloadGrantRegistry<PreparedExportArtifact>()
  return defaultGrants
}

function jsonError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
  userMessage: string
): FastifyReply {
  return reply
    .code(status)
    .header('cache-control', 'no-store')
    .send({ code, message, userMessage } satisfies SerializableError)
}

export function buildExportDownloadOverrides(): Record<string, OverrideHandler> {
  return {
    'export:prepareDownload': {
      async handle(args, request, reply, deps) {
        const user = request.session?.user
        if (user === undefined) {
          reply.code(401)
          return { error: 'unauthenticated' }
        }
        if (isDownloadLimitReached(user.id)) {
          reply.code(429)
          return {
            error: 'too-many-downloads',
            message: 'Too many concurrent downloads. Please wait for an ongoing download to finish.'
          }
        }
        const parsed = ExportArtifactRequestSchema.safeParse(args[0])
        if (!parsed.success) {
          reply.code(400)
          return { error: 'invalid-export-request', message: parsed.error.message }
        }
        const totalCount = await countXlsxRows(parsed.data, deps.session)
        const { token, expiresAt } = downloadGrants(deps).issue(user, {
          ...parsed.data,
          totalCount
        })
        return {
          downloadPath: `download/${token}`,
          expiresAt,
          ...(totalCount !== undefined && totalCount > MAX_XLSX_DATA_ROWS
            ? { truncated: true, rowCount: MAX_XLSX_DATA_ROWS, totalCount }
            : {})
        }
      }
    }
  }
}

function attachmentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

function progressPublisher(
  deps: DispatcherDeps,
  userId: number,
  downloadId: string,
  fileName: string
): (rows: number, done: boolean) => void {
  let lastSent = 0
  return (rows, done) => {
    const now = Date.now()
    if (!done && now - lastSent < PROGRESS_INTERVAL_MS) return
    lastSent = now
    const payload: ExportProgress = { current: rows, total: 0, done, downloadId, fileName }
    deps.events.publish(userId, 'export:progress', payload)
  }
}

function mapOpenError(reply: FastifyReply, error: unknown): FastifyReply {
  const message = error instanceof Error ? error.message : String(error)
  if (/not found/i.test(message)) {
    return jsonError(reply, 404, ErrorCode.NOT_FOUND, message, message)
  }
  if (/no genes|no coordinates/i.test(message)) {
    return jsonError(reply, 422, ErrorCode.INVALID_PARAMETERS, message, message)
  }
  reply.log.error({ err: error }, 'export artifact failed before streaming')
  return jsonError(reply, 500, ErrorCode.UNKNOWN, 'export failed', 'The export failed. Try again.')
}

async function handleDownload(
  request: FastifyRequest<{ Params: { token: string } }>,
  reply: FastifyReply,
  deps: DispatcherDeps
): Promise<FastifyReply> {
  const actor = requireOperation('http:export:download', request, reply)
  if (actor === undefined) return reply
  if (request.session.mustChangePassword === true) {
    return jsonError(
      reply,
      403,
      ErrorCode.UNKNOWN,
      'password-rotation-required',
      'Your password must be changed before any other action.'
    )
  }

  if (isDownloadLimitReached(actor.id)) {
    return jsonError(
      reply,
      429,
      ErrorCode.UNKNOWN,
      'too-many-downloads',
      'Too many concurrent downloads. Please wait for an ongoing download to finish.'
    )
  }

  const redeemed = downloadGrants(deps).redeem(request.params.token, actor.id)
  if (!redeemed.ok) {
    request.log.warn({ event: 'web-export', reason: redeemed.reason }, 'download grant refused')
    if (redeemed.reason === 'wrong-user') {
      return jsonError(reply, 403, ErrorCode.UNKNOWN, 'download-forbidden', 'Not your download.')
    }
    const expired = redeemed.reason === 'expired'
    return jsonError(
      reply,
      expired ? 410 : 404,
      ErrorCode.NOT_FOUND,
      expired ? 'download-expired' : 'download-not-found',
      'This download link has expired or was already used. Start the export again.'
    )
  }

  activeDownloads += 1
  activeDownloadsByUser.set(actor.id, (activeDownloadsByUser.get(actor.id) ?? 0) + 1)
  let downloadSlotReleased = false
  const releaseDownloadSlot = (): void => {
    if (downloadSlotReleased) return
    downloadSlotReleased = true
    activeDownloads = Math.max(0, activeDownloads - 1)
    const count = activeDownloadsByUser.get(actor.id) ?? 1
    if (count <= 1) {
      activeDownloadsByUser.delete(actor.id)
    } else {
      activeDownloadsByUser.set(actor.id, count - 1)
    }
  }

  const { grant } = redeemed
  let progress: (rows: number, done: boolean) => void = () => undefined
  let artifact
  try {
    artifact = await openExportArtifact(grant.artifact, deps.session, (rows, done) =>
      progress(rows, done)
    )
  } catch (error) {
    releaseDownloadSlot()
    return mapOpenError(reply, error)
  }

  const releaseArtifact = async (): Promise<void> => {
    releaseDownloadSlot()
    await artifact.release().catch((error: unknown) => {
      request.log.warn({ event: 'web-export', err: error }, 'export source release failed')
    })
  }

  try {
    progress = progressPublisher(deps, actor.id, grant.id, artifact.fileName)
    await recordApiReadAudit(deps, {
      key: artifact.auditKey,
      username: actor.username,
      target: exportAuditTarget(grant.artifact)
    })

    const source = Readable.from(artifact.body, { objectMode: false })
    let completed = false
    source.once('end', () => {
      completed = true
      releaseDownloadSlot()
      request.log.info({ event: 'web-export', key: artifact.auditKey }, 'web export finished')
    })
    source.once('close', () => {
      releaseDownloadSlot()
      if (completed) return
      artifact.release().catch((error: unknown) => {
        request.log.warn({ event: 'web-export', err: error }, 'export source release failed')
      })
    })

    return reply
      .header('content-type', artifact.contentType)
      .header('content-disposition', attachmentDisposition(artifact.fileName))
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .send(source)
  } catch (error) {
    await releaseArtifact()
    throw error
  }
}

function exportAuditTarget(artifact: ExportArtifactRequest): AuditTarget {
  switch (artifact.kind) {
    case 'variants':
      return { case_id: artifact.caseId }
    case 'panel-bed':
      return { object_id: artifact.panelId }
    case 'cohort':
      return {}
  }
}

export function registerExportDownloadRoutes(app: FastifyInstance, deps: DispatcherDeps): void {
  app.get<{ Params: { token: string } }>(
    DOWNLOAD_ROUTE,
    {
      exposeHeadRoute: false,
      schema: {
        tags: ['export'],
        summary: 'Download a prepared export artifact (CSV, XLSX or BED)',
        description:
          'Redeems a single-use, user-bound, short-lived token returned by ' +
          'POST /api/export/prepareDownload and streams the artifact as an attachment.'
      }
    },
    async (request, reply) => handleDownload(request, reply, deps)
  )
}
