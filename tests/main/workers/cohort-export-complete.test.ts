// @vitest-environment node
/**
 * A cohort export never loses rows silently: it writes everything up to
 * Excel's row limit and, beyond it, says so in the result and the info sheet.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as XLSX from 'xlsx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { runCohortExport } from '../../../src/main/workers/cohort-export'
import { ExportWorkerClient } from '../../../src/main/workers/export-worker-client'
import { MAX_XLSX_DATA_ROWS } from '../../../src/shared/export/xlsx-stream'
import type { CohortSearchParams } from '../../../src/shared/types/cohort'
import type { ExportCompletion } from '../../../src/shared/types/export-worker'

const ROWS = 2_500

describe('SQLite cohort export completeness', () => {
  let dir: string
  let service: DatabaseService

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-cohort-complete-'))
    service = new DatabaseService(join(dir, 'test.db'))
    const caseId = service.cases.createCase('one', '/tmp/one.json', 0, 'GRCh38')
    service.variants.insertVariantsBatch(
      caseId,
      Array.from({ length: ROWS }, (_, i) => ({
        chr: String(1 + (i % 22)),
        pos: 1000 + i,
        ref: 'A',
        alt: 'T',
        gt_num: '0/1',
        // Ties in every sort: a page boundary must neither repeat nor skip a row.
        gene_symbol: `G${i % 5}`,
        cadd: i % 40
      })) as never
    )
    service.cohortSummary.rebuild()
  })

  afterEach(() => {
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function run(params: CohortSearchParams, options?: Parameters<typeof runCohortExport>[6]) {
    const file = join(dir, 'cohort.xlsx')
    const result = await runCohortExport(
      service.database,
      params,
      file,
      () => undefined,
      undefined,
      undefined,
      options
    )
    const { Sheets } = XLSX.read(readFileSync(file))
    const rows = XLSX.utils.sheet_to_json<{ Position: number }>(Sheets['Cohort Variants'])
    const info = XLSX.utils.sheet_to_json<string[]>(Sheets['Export Info'], { header: 1 })
    return { result, positions: rows.map((r) => r.Position), info }
  }

  it.each([[{}], [{ sort_by: 'gene_symbol', sort_order: 'asc' }], [{ sort_by: 'cadd_phred' }]])(
    'writes every row once, in the order of the table: %j',
    async (params) => {
      const sorted = params as CohortSearchParams
      const { result, positions, info } = await run(sorted)
      const table = service.cohort.getCohortVariants({ ...sorted, limit: ROWS }).data
      expect(positions).toEqual(table.map((row) => row.pos))
      expect(new Set(positions).size).toBe(ROWS)
      expect(result).toEqual({ filePath: join(dir, 'cohort.xlsx'), rowCount: ROWS })
      expect(info.flat()).not.toContain('Truncated')
    }
  )

  it('says in the result and the info sheet how many rows are missing', async () => {
    const { result, positions, info } = await run({}, { maxRows: 1_000 })
    expect(positions).toHaveLength(1_000)
    expect(result).toMatchObject({ rowCount: 1_000, truncated: true, totalCount: ROWS })
    const note = info.find((row) => row[0] === 'Truncated')
    expect(note?.[1]).toContain('only the first 1,000 of 2,500 matching variants')
  })

  it('is not cut at exactly the row limit', async () => {
    const { result } = await run({}, { maxRows: ROWS })
    expect(result.truncated).toBeUndefined()
    expect(MAX_XLSX_DATA_ROWS).toBe(1_048_575)
  })

  it('names the filters the user set, not their resolved form', async () => {
    const { result, info } = await run(
      { cadd_min: 38, panel_intervals: [{ chr: '1', start: 1, end: 900_000 }] },
      { filters: { cadd_min: 38, active_panel_ids: [3], panel_padding_bp: 5000 } }
    )
    expect(result.rowCount).toBeLessThan(ROWS)
    expect(info).toContainEqual(['Min CADD', 38])
    expect(info).toContainEqual(['Active Panel IDs', '3'])
    expect(info).toContainEqual(['Panel Padding (bp)', 5000])
  })
})

describe('ExportWorkerClient', () => {
  it('hands the truncation of the worker on to its caller', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-export-client-'))
    try {
      const worker = join(dir, 'worker.cjs')
      writeFileSync(
        worker,
        `const { parentPort } = require('node:worker_threads')
         parentPort.once('message', (msg) => parentPort.postMessage({
           type: 'complete', filePath: msg.outputFilePath, rowCount: 10, truncated: true,
           totalCount: 12 }))`
      )
      const completion = await vi.waitFor(
        () =>
          new Promise<ExportCompletion>((resolve, reject) => {
            new ExportWorkerClient(worker).startCohort({
              dbPath: 'unused',
              params: {},
              filters: {},
              outputFilePath: join(dir, 'out.xlsx'),
              onProgress: () => undefined,
              onComplete: resolve,
              onError: (error) => reject(new Error(error))
            })
          })
      )
      expect(completion).toEqual({
        filePath: join(dir, 'out.xlsx'),
        rowCount: 10,
        truncated: true,
        totalCount: 12
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
