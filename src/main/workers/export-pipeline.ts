/**
 * Pure export pipeline logic extracted from export-worker.ts.
 *
 * This module handles the core export orchestration (query execution,
 * CSV streaming, XLSX worksheet building) without any worker_threads
 * dependencies (parentPort, workerData). This makes the logic testable
 * in isolation.
 */
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  accessSync,
  closeSync,
  constants,
  createWriteStream,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  rmSync,
  statSync
} from 'node:fs'
import { rename } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export function defaultExportTempFilePath(outputFilePath: string): string {
  return join(dirname(outputFilePath), `.varlens-export-${randomUUID()}.part`)
}

export function isDevicePath(filePath: string): boolean {
  if (/^(?:\\\\\.\\|NUL$)/i.test(filePath)) return true
  try {
    const st = statSync(filePath, { throwIfNoEntry: false })
    return (
      st !== undefined &&
      (st.isCharacterDevice() || st.isBlockDevice() || st.isFIFO() || st.isSocket())
    )
  } catch {
    return false
  }
}

export function prepareExportFilePath(
  outputFilePath: string,
  customTempFilePath?: string
): {
  tempFilePath: string
  isDevice: boolean
} {
  if (existsSync(outputFilePath)) {
    accessSync(outputFilePath, constants.W_OK)
  }
  const isDevice = isDevicePath(outputFilePath)
  const tempFilePath = isDevice
    ? outputFilePath
    : (customTempFilePath ?? defaultExportTempFilePath(outputFilePath))
  return { tempFilePath, isDevice }
}
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import type { ExportCompletion } from '../../shared/types/export-worker'
import { caseExportInfoRows, type CaseExportFilters } from '../../shared/export/filter-summary'
import { formatCellValue, csvEscape } from './export-renderer'
import { CASE_ANNOTATION_EXPORT_COLUMNS } from '../../shared/config/export.config'
import { createCaseAnnotationBatchLookup } from '../database/annotation-export-lookup'
import {
  xlsxStream,
  type XlsxSheetSpec,
  type XlsxStreamResult,
  type XlsxCell
} from '../../shared/export/xlsx-stream'

/** Column definition for export output. */
export interface ExportColumn {
  key: string
  header: string
}

/** The standard set of columns exported from VarLens. */
export const EXPORT_COLUMNS: ExportColumn[] = [
  { key: 'chr', header: 'Chromosome' },
  { key: 'pos', header: 'Position' },
  { key: 'ref', header: 'Reference' },
  { key: 'alt', header: 'Alternate' },
  { key: 'gt_num', header: 'Genotype' },
  { key: 'gene_symbol', header: 'Gene' },
  { key: 'func', header: 'Consequence' },
  { key: 'consequence', header: 'Impact' },
  { key: 'transcript', header: 'Transcript' },
  { key: 'cdna', header: 'cDNA' },
  { key: 'aa_change', header: 'AA Change' },
  { key: 'gnomad_af', header: 'gnomAD AF' },
  { key: 'cadd', header: 'CADD' },
  { key: 'qual', header: 'Quality' },
  { key: 'clinvar', header: 'ClinVar' },
  { key: 'hpo_sim_score', header: 'HPO Similarity' },
  { key: 'moi', header: 'MOI' },
  ...CASE_ANNOTATION_EXPORT_COLUMNS
]

/** Extra columns appended for SV variant exports. */
export const SV_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { key: 'end_pos', header: 'End Position' },
  { key: 'sv_type', header: 'SV Type' },
  { key: 'sv_length', header: 'SV Length' },
  { key: '_sv_support', header: 'SV Support' },
  { key: '_sv_vaf', header: 'SV VAF' },
  { key: '_sv_is_precise', header: 'SV Precise' }
]

/** Extra columns appended for CNV variant exports. */
export const CNV_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { key: 'end_pos', header: 'End Position' },
  { key: 'sv_type', header: 'CNV Type' },
  { key: 'sv_length', header: 'CNV Length' },
  { key: '_cnv_copy_number', header: 'Copy Number' },
  { key: '_cnv_gq', header: 'CNV Quality' }
]

/** Extra columns appended for STR variant exports. */
export const STR_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { key: 'end_pos', header: 'End Position' },
  { key: '_str_repeat_id', header: 'Repeat ID' },
  { key: '_str_repeat_unit', header: 'Repeat Unit' },
  { key: '_str_ref_copies', header: 'Ref Copies' },
  { key: '_str_alt_copies', header: 'Alt Copies' },
  { key: '_str_status', header: 'STR Status' },
  { key: '_str_normal_max', header: 'Normal Max' },
  { key: '_str_pathologic_min', header: 'Pathologic Min' },
  { key: '_str_disease', header: 'STR Disease' }
]

/** Return export columns for the active variant type (default/SNV keeps base columns). */
export function getExportColumns(variantType?: string): readonly ExportColumn[] {
  if (variantType === 'sv') return [...EXPORT_COLUMNS, ...SV_EXPORT_COLUMNS]
  if (variantType === 'cnv') return [...EXPORT_COLUMNS, ...CNV_EXPORT_COLUMNS]
  if (variantType === 'str') return [...EXPORT_COLUMNS, ...STR_EXPORT_COLUMNS]
  return EXPORT_COLUMNS
}

/** Parameters for running an export pipeline. */
export interface ExportPipelineParams {
  db: DatabaseType
  compiledSql: string
  compiledParams: readonly unknown[]
  outputFilePath: string
  tempFilePath?: string
  tempFilePrecreated?: { dev: number; ino: number }
  format: 'csv' | 'xlsx'
  caseName: string
  filters: CaseExportFilters
  onProgress?: (current: number, total: number) => void
}

/**
 * Shared generator that chunks variants and attaches annotations.
 * stmt.iterate is entered on first pull and always closed in finally.
 * Holds a DEFERRED read transaction across the entire iteration so that
 * partial trailing chunks observe a consistent read snapshot.
 */
export function* iterateAnnotatedRows(
  db: DatabaseType,
  compiledSql: string,
  compiledParams: readonly unknown[]
): Generator<Record<string, unknown>> {
  const startedTx = !db.inTransaction
  if (startedTx) db.exec('BEGIN DEFERRED')
  let iterator: IterableIterator<Record<string, unknown>> | undefined

  try {
    const stmt = db.prepare(compiledSql)
    iterator = stmt.iterate(...compiledParams) as IterableIterator<Record<string, unknown>>
    const batchLookup = createCaseAnnotationBatchLookup(db)

    let chunk: Record<string, unknown>[] = []
    for (const variant of iterator) {
      chunk.push(variant)
      if (chunk.length >= 200) {
        const annotations = batchLookup(chunk)
        for (const v of chunk) {
          yield { ...v, ...annotations.get(v.id) }
        }
        chunk = []
      }
    }
    if (chunk.length > 0) {
      const annotations = batchLookup(chunk)
      for (const v of chunk) {
        yield { ...v, ...annotations.get(v.id) }
      }
    }
  } finally {
    iterator?.return?.()
    if (startedTx && db.inTransaction) {
      db.exec('ROLLBACK')
    }
  }
}

export interface StreamToExportFileOptions {
  outputFilePath: string
  customTempFilePath?: string
  tempFilePrecreated?: { dev: number; ino: number }
  encoding?: BufferEncoding
}

/**
 * Shared helper that opens a temporary export file (or device), verifies its
 * inode identity against client reservations, sets permissions, streams source chunks,
 * renames atomically to outputFilePath, and safely cleans up partial files on error.
 */
export async function streamToExportFile(
  source: Iterable<unknown> | AsyncIterable<unknown>,
  options: StreamToExportFileOptions
): Promise<void> {
  const { outputFilePath, customTempFilePath, tempFilePrecreated, encoding } = options
  const { tempFilePath, isDevice } = prepareExportFilePath(outputFilePath, customTempFilePath)

  let fd: number | null = null
  let createdTempFile = false
  let stream: ReturnType<typeof createWriteStream> | null = null

  try {
    if (isDevice) {
      stream = createWriteStream(tempFilePath, encoding !== undefined ? { encoding } : undefined)
    } else {
      let targetMode = 0o600
      try {
        targetMode = statSync(outputFilePath).mode & 0o777
      } catch {
        // Destination does not exist yet; default to 0o600
      }

      if (tempFilePrecreated !== undefined) {
        if (lstatSync(tempFilePath).isSymbolicLink()) {
          throw new Error('Refusing to write to unexpected or replaced temporary export file')
        }
        const openFlags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)
        fd = openSync(tempFilePath, openFlags)
        const st = fstatSync(fd)
        if (
          !st.isFile() ||
          st.dev !== tempFilePrecreated.dev ||
          st.ino !== tempFilePrecreated.ino
        ) {
          throw new Error('Refusing to write to unexpected or replaced temporary export file')
        }
        createdTempFile = true
        fchmodSync(fd, targetMode)
      } else {
        fd = openSync(tempFilePath, 'wx', targetMode)
        createdTempFile = true
        fchmodSync(fd, targetMode)
      }

      stream = createWriteStream(tempFilePath, {
        fd,
        autoClose: true,
        ...(encoding !== undefined ? { encoding } : {})
      })
    }

    await pipeline(Readable.from(source), stream)
    if (!isDevice) {
      await rename(tempFilePath, outputFilePath)
    }
  } catch (error) {
    if (stream !== null) {
      stream.destroy()
    } else if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    if (createdTempFile && !isDevice) {
      try {
        rmSync(tempFilePath, { force: true })
      } catch {
        // ignore
      }
    }
    throw error
  }
}

/**
 * Run the CSV export pipeline: stream query results to a CSV file.
 */
async function runCsvPipeline(params: ExportPipelineParams): Promise<ExportCompletion> {
  const {
    db,
    compiledSql,
    compiledParams,
    outputFilePath,
    tempFilePath: customTempFilePath,
    tempFilePrecreated,
    onProgress
  } = params

  onProgress?.(0, 0)

  const columns = getExportColumns(params.filters.variant_type)
  let rowCount = 0
  function* csvLines(): Generator<string> {
    yield columns.map((col) => csvEscape(col.header)).join(',') + '\r\n'
    for (const row of iterateAnnotatedRows(db, compiledSql, compiledParams)) {
      const cells = columns.map((col) => csvEscape(formatCellValue(col.key, row[col.key])))
      yield cells.join(',') + '\r\n'
      rowCount++
      if (rowCount % 1000 === 0) onProgress?.(rowCount, 0)
    }
  }

  await streamToExportFile(csvLines(), {
    outputFilePath,
    customTempFilePath,
    tempFilePrecreated,
    encoding: 'utf8'
  })

  onProgress?.(rowCount, rowCount)
  return { rowCount, filePath: outputFilePath }
}

/**
 * Run the XLSX export pipeline: stream worksheets incrementally to file.
 */
async function runXlsxPipeline(params: ExportPipelineParams): Promise<ExportCompletion> {
  const {
    db,
    compiledSql,
    compiledParams,
    outputFilePath,
    tempFilePath: customTempFilePath,
    tempFilePrecreated,
    caseName,
    filters,
    onProgress
  } = params

  onProgress?.(0, 0)

  const columns = getExportColumns(filters.variant_type)
  const headers = columns.map((col) => col.header)
  const result: XlsxStreamResult = { rowCount: 0, truncated: false }

  async function* generateRows(): AsyncGenerator<readonly XlsxCell[]> {
    for (const row of iterateAnnotatedRows(db, compiledSql, compiledParams)) {
      yield columns.map((col) => formatCellValue(col.key, row[col.key]))
      if ((result.rowCount + 1) % 1000 === 0) {
        onProgress?.(result.rowCount + 1, 0)
      }
    }
  }

  const sheet: XlsxSheetSpec = {
    name: 'Variants',
    header: headers,
    rows: generateRows()
  }

  const info = {
    name: 'Export Info',
    rows: (res: XlsxStreamResult) => caseExportInfoRows(caseName, filters, res)
  }

  await streamToExportFile(xlsxStream(sheet, result, info), {
    outputFilePath,
    customTempFilePath,
    tempFilePrecreated
  })

  onProgress?.(result.rowCount, result.rowCount)
  return {
    rowCount: result.rowCount,
    filePath: outputFilePath,
    ...(result.truncated ? { truncated: true } : {})
  }
}

/**
 * Run the export pipeline for the given format.
 *
 * This is the main entry point — the worker shell delegates to this function
 * after setting up the DB connection and worker plumbing.
 */
export async function runExportPipeline(params: ExportPipelineParams): Promise<ExportCompletion> {
  if (params.format === 'csv') {
    return runCsvPipeline(params)
  } else {
    return runXlsxPipeline(params)
  }
}
