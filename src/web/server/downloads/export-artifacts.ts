/**
 * Export artifacts the web server can deliver through a download grant:
 *
 *   - `variants`  one case's filtered variants    CSV or XLSX
 *   - `cohort`    filtered cohort variants        CSV or XLSX
 *   - `panel-bed` a gene panel as BED intervals   BED (gene coordinates from
 *                 the bundled gene reference DB; panel tooling is P-C's,
 *                 this module only owns delivery)
 *
 * Requests are validated with the same zod schemas the desktop IPC handlers
 * use. Tabular artifacts stream rows from the Postgres query stream; nothing
 * is buffered whole (CSV in ~64 KiB chunks, XLSX via xlsx-stream.ts).
 */
import { z } from 'zod'

import { COHORT_EXPORT_COLUMNS } from '../../../main/workers/cohort-export'
import { getExportColumns, type ExportColumn } from '../../../main/workers/export-pipeline'
import { csvEscape, formatCellValue } from '../../../main/workers/export-renderer'
import { generateBedContentForSession } from '../../../main/ipc/handlers/panels-session'
import type { StorageSession } from '../../../main/storage/session'
import {
  CohortSearchParamsSchema,
  VariantExportParamsSchema
} from '../../../shared/api/schemas/export'
import { PanelExportBedSchema } from '../../../shared/types/ipc-schemas'
import { getWebGeneReferenceService } from '../web-gene-reference'
import { caseExportInfoRows, cohortExportInfoRows } from '../../../shared/export/filter-summary'
import {
  xlsxStream,
  type XlsxCell,
  type XlsxStreamResult
} from '../../../shared/export/xlsx-stream'

const ExportFormatSchema = z.enum(['csv', 'xlsx']).default('csv')

export const ExportArtifactRequestSchema = z.discriminatedUnion('kind', [
  VariantExportParamsSchema.extend({ kind: z.literal('variants'), format: ExportFormatSchema }),
  z.object({
    kind: z.literal('cohort'),
    format: ExportFormatSchema,
    params: CohortSearchParamsSchema
  }),
  PanelExportBedSchema.extend({ kind: z.literal('panel-bed') })
])

export type ExportArtifactRequest = z.infer<typeof ExportArtifactRequestSchema>

/** A request as its download grant carries it. */
export type PreparedExportArtifact = ExportArtifactRequest & {
  /** Matching rows, known for XLSX (see {@link countXlsxRows}). */
  totalCount?: number
}

type TabularRequest = Extract<ExportArtifactRequest, { kind: 'variants' | 'cohort' }>
type TabularCohortParams = Extract<TabularRequest, { kind: 'cohort' }>['params']

type Row = Record<string, unknown>

export interface OpenedArtifact {
  fileName: string
  contentType: string
  /** Audit key recorded when the artifact is streamed. */
  auditKey: string
  body: AsyncIterable<Buffer | string>
  /** Release the row source early (client abort); idempotent. */
  release: () => Promise<void>
}

export interface ArtifactProgress {
  (rows: number, done: boolean): void
}

const CHUNK_TARGET_CHARS = 64 * 1024
const CSV_TYPE = 'text/csv; charset=utf-8'
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const BED_TYPE = 'text/plain; charset=utf-8'

/** Same sanitisation as the desktop save-dialog default name. */
export function exportFileStem(name: string): string {
  return name.replace(/[^a-z0-9]/gi, '_')
}

export function artifactFileName(request: ExportArtifactRequest, panelName?: string): string {
  switch (request.kind) {
    case 'variants':
      return `${exportFileStem(request.caseName)}_variants.${request.format}`
    case 'cohort':
      return `cohort_variants_${new Date().toISOString().slice(0, 10)}.${request.format}`
    case 'panel-bed':
      return `${(panelName ?? `panel_${request.panelId}`).replace(/[^a-zA-Z0-9_-]/g, '_')}_${request.assembly}.bed`
  }
}

/**
 * Pull the first row before anything is sent, so a query that fails up front
 * (bad filter, DB down) surfaces as a JSON error instead of a truncated file.
 * `release` returns the source iterator exactly once (ends the pg stream and
 * frees its pooled client).
 */
async function primedRows(source: AsyncIterable<Row>): Promise<{
  rows: AsyncIterable<Row>
  release: () => Promise<void>
}> {
  const iterator = source[Symbol.asyncIterator]()
  const first = await iterator.next()
  let released = first.done === true
  const release = async (): Promise<void> => {
    if (released) return
    released = true
    await iterator.return?.()
  }
  async function* rows(): AsyncGenerator<Row> {
    try {
      let current = first
      while (current.done !== true && !released) {
        yield current.value
        current = await iterator.next()
      }
      if (current.done === true) released = true
    } finally {
      await release()
    }
  }
  return { rows: rows(), release }
}

async function* countRows<T>(
  source: AsyncIterable<T>,
  progress: ArtifactProgress
): AsyncGenerator<T> {
  let rows = 0
  for await (const item of source) {
    rows += 1
    if (rows % 1000 === 0) progress(rows, false)
    yield item
  }
  progress(rows, true)
}

async function* csvBody(
  columns: readonly ExportColumn[],
  rows: AsyncIterable<Row>
): AsyncGenerator<string> {
  let buffer = `${columns.map((column) => csvEscape(column.header)).join(',')}\r\n`
  for await (const row of rows) {
    buffer += `${columns.map((c) => csvEscape(formatCellValue(c.key, row[c.key]))).join(',')}\r\n`
    if (buffer.length >= CHUNK_TARGET_CHARS) {
      yield buffer
      buffer = ''
    }
  }
  if (buffer !== '') yield buffer
}

async function* xlsxCells(
  columns: readonly ExportColumn[],
  rows: AsyncIterable<Row>
): AsyncGenerator<XlsxCell[]> {
  for await (const row of rows) {
    yield columns.map((c) => formatCellValue(c.key, row[c.key]) as XlsxCell)
  }
}

/** An export holds every matching row, whatever page the client was on. */
function wholeCohort(params: TabularCohortParams): TabularCohortParams {
  return { ...params, limit: undefined, offset: undefined, cursor: undefined }
}

/**
 * Rows an XLSX export matches, or undefined for the formats without a row
 * limit. Counted before the download starts, because the browser saves the
 * stream on its own: this is the only chance to tell the user that Excel's
 * row limit will cut the file.
 */
export async function countXlsxRows(
  request: ExportArtifactRequest,
  session: StorageSession
): Promise<number | undefined> {
  if (request.kind === 'panel-bed' || request.format !== 'xlsx') return undefined
  const page = (await session.getReadExecutor().execute(
    request.kind === 'variants'
      ? {
          type: 'variants:query',
          params: [{ ...request.filters, case_id: request.caseId }, 1, 0, undefined, false, false]
        }
      : {
          type: 'cohort:query',
          params: [{ ...wholeCohort(request.params), limit: 0, _count_needed: true }]
        }
  )) as { total_count: number }
  return page.total_count
}

async function openTabular(
  request: TabularRequest & Pick<PreparedExportArtifact, 'totalCount'>,
  session: StorageSession,
  progress: ArtifactProgress
): Promise<OpenedArtifact> {
  const source = (await session
    .getReadExecutor()
    .execute(
      request.kind === 'variants'
        ? { type: 'export:variants', params: [{ ...request.filters, case_id: request.caseId }] }
        : { type: 'export:cohort', params: [wholeCohort(request.params)] }
    )) as AsyncIterable<Row>
  const { rows, release } = await primedRows(source)
  const counted = countRows(rows, progress)
  const columns =
    request.kind === 'variants'
      ? getExportColumns(
          typeof request.filters.variant_type === 'string'
            ? request.filters.variant_type
            : undefined
        )
      : COHORT_EXPORT_COLUMNS
  const fileName = artifactFileName(request)
  const auditKey = `export:${request.kind}`

  if (request.format === 'csv') {
    return { fileName, contentType: CSV_TYPE, auditKey, body: csvBody(columns, counted), release }
  }

  const result: XlsxStreamResult = { rowCount: 0, truncated: false }
  const info = {
    name: 'Export Info',
    rows: (r: XlsxStreamResult) => {
      const counts = { ...r, totalCount: request.totalCount }
      return request.kind === 'variants'
        ? caseExportInfoRows(request.caseName, request.filters, counts)
        : cohortExportInfoRows(request.params, counts)
    }
  }
  const body = xlsxStream(
    {
      name: request.kind === 'variants' ? 'Variants' : 'Cohort Variants',
      header: columns.map((c) => c.header),
      rows: xlsxCells(columns, counted)
    },
    result,
    info
  )
  return { fileName, contentType: XLSX_TYPE, auditKey, body, release }
}

async function openPanelBed(
  request: Extract<ExportArtifactRequest, { kind: 'panel-bed' }>,
  session: StorageSession,
  progress: ArtifactProgress
): Promise<OpenedArtifact> {
  const bed = await generateBedContentForSession(
    session,
    request.panelId,
    request.assembly,
    request.paddingBp,
    getWebGeneReferenceService()
  )
  progress(bed.geneCount, true)
  async function* body(): AsyncGenerator<string> {
    yield `${bed.lines.join('\n')}\n`
  }
  return {
    fileName: artifactFileName(request, bed.panelName),
    contentType: BED_TYPE,
    auditKey: 'panels:exportBed',
    body: body(),
    release: async () => undefined
  }
}

/** Open the artifact for streaming. Throws before any byte is produced on early failure. */
export async function openExportArtifact(
  request: PreparedExportArtifact,
  session: StorageSession,
  progress: ArtifactProgress
): Promise<OpenedArtifact> {
  return request.kind === 'panel-bed'
    ? openPanelBed(request, session, progress)
    : openTabular(request, session, progress)
}
