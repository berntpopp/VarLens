/**
 * Message types for the export worker thread.
 * Follows the same pattern as import-worker.ts message types.
 *
 * Architecture: The main thread compiles the Kysely query and sends
 * the resulting SQL+parameters to the worker. The worker only handles
 * DB connection, query execution, and XLSX generation — no filter
 * logic duplication.
 */

import type { CohortSearchParams } from './cohort'

/** Main thread → worker */
export type ExportMainMessage = ExportVariantsStartMessage | ExportCohortStartMessage

/** Cohort XLSX export (query + workbook build run inside the worker). */
export interface ExportCohortStartMessage {
  type: 'start-cohort'
  dbPath: string
  encryptionKey?: string
  params: CohortSearchParams
  outputFilePath: string
  tempFilePath?: string
  tempFilePrecreated?: { dev: number; ino: number }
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
  caseName: string
  /** Active filter summary for metadata sheet */
  filterSummary: ExportFilterSummary
  /** Export format — inferred from the output file extension in the main process */
  format: 'xlsx' | 'csv'
}

/** Summary of active filters for the Excel metadata sheet */
export interface ExportFilterSummary {
  variant_type?: string
  gene_symbol?: string
  consequences?: string[]
  funcs?: string[]
  clinvars?: string[]
  gnomad_af_max?: number
  carrier_count_max?: number
  cadd_min?: number
  max_internal_af?: number
  hpo_sim_score_min?: number
  inheritance_modes?: string[]
  active_panel_ids?: number[]
  starred_only?: boolean
  has_comment?: boolean
  acmg_classifications?: string[]
  tag_ids?: number[]
  search_query?: string
}

/** Worker → main thread */
export type ExportWorkerMessage =
  | { type: 'progress'; current: number; total: number }
  | { type: 'complete'; filePath: string; rowCount: number; truncated?: boolean }
  | { type: 'error'; error: string; stack?: string }
