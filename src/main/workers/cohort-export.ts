/**
 * Cohort XLSX export — runs inside the export worker.
 *
 * Streams the rows of one query into an XLSX file using xlsxStream, so memory
 * stays bounded whatever the size of the cohort.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { CohortService } from '../database/cohort'
import { isCohortSummaryStale } from '../database/cohort-summary-case-removal'
import { CohortSummaryRefreshingError } from '../../shared/errors/cohort-summary-refreshing'
import type { ChangeGate } from '../services/drive/change-gate'
import type { CohortSearchParams } from '../../shared/types/cohort'
import { streamToExportFile, type ExportColumn } from './export-pipeline'
import { formatCellValue } from './export-renderer'
import { COHORT_ANNOTATION_EXPORT_COLUMNS } from '../../shared/config/export.config'
import { createCohortAnnotationBatchLookup } from '../database/annotation-export-lookup'
import { cohortExportInfoRows } from '../../shared/export/filter-summary'
import type { ExportCompletion } from '../../shared/types/export-worker'
import {
  MAX_XLSX_DATA_ROWS,
  xlsxStream,
  type XlsxSheetSpec,
  type XlsxStreamResult,
  type XlsxCell
} from '../../shared/export/xlsx-stream'

const PROGRESS_EVERY_ROWS = 1_000

/** Cohort export column headers (shared with the PostgreSQL CSV export). */
export const COHORT_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { key: 'chr', header: 'Chromosome' },
  { key: 'pos', header: 'Position' },
  { key: 'ref', header: 'Reference' },
  { key: 'alt', header: 'Alternate' },
  { key: 'gene_symbol', header: 'Gene' },
  { key: 'cdna', header: 'cDNA Change' },
  { key: 'aa_change', header: 'AA Change' },
  { key: 'consequence', header: 'Impact' },
  { key: 'func', header: 'Consequence' },
  { key: 'clinvar', header: 'ClinVar' },
  { key: 'gnomad_af', header: 'gnomAD AF' },
  { key: 'cadd_phred', header: 'CADD Score' },
  { key: 'carrier_count', header: 'Carriers' },
  { key: 'total_cases', header: 'Total Cases' },
  { key: 'cohort_frequency', header: 'Cohort Frequency' },
  { key: 'het_count', header: 'Heterozygous' },
  { key: 'hom_count', header: 'Homozygous' },
  { key: 'transcript', header: 'Transcript' },
  ...COHORT_ANNOTATION_EXPORT_COLUMNS
]

export interface CohortExportOptions {
  /** The filters as the user set them, for the info sheet (default: `params`). */
  filters?: CohortSearchParams
  /** See `StreamToExportFileOptions`. */
  gate?: ChangeGate
  /** Data rows of the sheet; Excel's row limit unless a test lowers it. */
  maxRows?: number
}

/**
 * Stream the matching cohort variants, in the table's order, into an XLSX
 * workbook. Rows beyond Excel's row limit cannot be written: the result and
 * the info sheet then say so, with the number of matching variants.
 */
export async function runCohortExport(
  db: DatabaseType,
  params: CohortSearchParams,
  outputFilePath: string,
  onProgress: (current: number, total: number) => void,
  customTempFilePath?: string,
  tempFilePrecreated?: { dev: number; ino: number },
  options: CohortExportOptions = {}
): Promise<ExportCompletion> {
  const maxRows = options.maxRows ?? MAX_XLSX_DATA_ROWS
  // One read snapshot for the count, the rows and their annotations.
  const startedTx = !db.inTransaction
  if (startedTx) db.exec('BEGIN DEFERRED')

  try {
    // The summary is what gets exported: never write a file from a stale one.
    // The main process waited for a pending refresh before starting this job.
    if (isCohortSummaryStale(db)) throw new CohortSummaryRefreshingError()

    const cohortService = new CohortService(db)
    const totalCases = cohortService.getCohortSummary().total_cases
    const totalCount = totalCases === 0 ? 0 : cohortService.countCohortVariants(params)
    const truncated = totalCount > maxRows
    onProgress(0, totalCount)
    const batchLookup = createCohortAnnotationBatchLookup(db)
    const result: XlsxStreamResult = { rowCount: 0, truncated: false }

    async function* generateCohortRows(): AsyncGenerator<readonly XlsxCell[]> {
      for (const chunk of chunked(
        cohortService.iterateCohortVariants(params, Math.min(totalCount, maxRows)),
        200
      )) {
        const annotations = batchLookup(chunk)
        for (const variant of chunk) {
          const key = `${variant.chr}:${variant.pos}:${variant.ref}:${variant.alt}:${variant.genome_build}`
          const row: Record<string, unknown> = { ...variant, ...annotations.get(key) }
          yield COHORT_EXPORT_COLUMNS.map(
            (col) => formatCellValue(col.key, row[col.key]) as XlsxCell
          )
          if (result.rowCount % PROGRESS_EVERY_ROWS === 0) onProgress(result.rowCount, totalCount)
        }
      }
    }

    const sheet: XlsxSheetSpec = {
      name: 'Cohort Variants',
      header: COHORT_EXPORT_COLUMNS.map((col) => col.header),
      rows: generateCohortRows()
    }

    const info = {
      name: 'Export Info',
      rows: ({ rowCount, shortenedCells }: XlsxStreamResult) =>
        cohortExportInfoRows(
          options.filters ?? params,
          { rowCount, totalCount, truncated, shortenedCells },
          totalCases
        )
    }

    await streamToExportFile(xlsxStream(sheet, result, info), {
      outputFilePath,
      customTempFilePath,
      tempFilePrecreated,
      gate: options.gate
    })

    onProgress(result.rowCount, totalCount)
    return {
      filePath: outputFilePath,
      rowCount: result.rowCount,
      ...(truncated ? { truncated, totalCount } : {})
    }
  } finally {
    if (startedTx && db.inTransaction) {
      db.exec('ROLLBACK')
    }
  }
}

function* chunked<T>(rows: Iterable<T>, size: number): Generator<T[]> {
  let chunk: T[] = []
  for (const row of rows) {
    chunk.push(row)
    if (chunk.length === size) {
      yield chunk
      chunk = []
    }
  }
  if (chunk.length > 0) yield chunk
}
