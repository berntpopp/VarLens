/**
 * Message types for the export worker thread.
 * Follows the same pattern as import-worker.ts message types.
 *
 * Architecture: The main thread compiles the Kysely query and sends
 * the resulting SQL+parameters to the worker. The worker only handles
 * DB connection, query execution, and XLSX generation — no filter
 * logic duplication.
 */

import type { CaseExportFilters } from '../export/filter-summary'
import type { CohortSearchParams } from './cohort'

/** Main thread → worker */
export type ExportMainMessage = ExportVariantsStartMessage | ExportCohortStartMessage

/** Cohort XLSX export (query + workbook build run inside the worker). */
export interface ExportCohortStartMessage {
  type: 'start-cohort'
  dbPath: string
  encryptionKey?: string
  /** Query parameters, with an active panel already resolved to regions. */
  params: CohortSearchParams
  /** The filters as the user set them, for the info sheet. */
  filters: CohortSearchParams
  outputFilePath: string
  tempFilePath?: string
  tempFilePrecreated?: { dev: number; ino: number }
  /** Asked before the finished file is moved into place (main/services/drive/change-gate.ts). */
  gate?: Int32Array
}

export type ExportVariantsStartMessage = {
  type: 'start'
  dbPath: string
  encryptionKey?: string
  /** Pre-compiled SQL from Kysely (includes WHERE, ORDER BY, LIMIT) */
  compiledSql: string
  /** Parameterized values for the compiled SQL */
  compiledParams: readonly unknown[]
  outputFilePath: string
  tempFilePath?: string
  tempFilePrecreated?: { dev: number; ino: number }
  /** Asked before the finished file is moved into place (main/services/drive/change-gate.ts). */
  gate?: Int32Array
  caseName: string
  /** The filters as the user set them, for the info sheet and the column set */
  filters: CaseExportFilters
  /** Export format — inferred from the output file extension in the main process */
  format: 'xlsx' | 'csv'
}

/** What a finished export wrote. */
export interface ExportCompletion {
  filePath: string
  rowCount: number
  /** The Excel row limit cut the file: it holds `rowCount` of `totalCount` rows. */
  truncated?: boolean
  totalCount?: number
}

/** Worker → main thread */
export type ExportWorkerMessage =
  | { type: 'progress'; current: number; total: number }
  | ({ type: 'complete' } & ExportCompletion)
  | { type: 'error'; error: string; stack?: string }
