/**
 * Cohort XLSX export runs in the export worker (audit 05, M-3): query,
 * workbook build and write happen off the main thread, with progress and
 * cancellation. Uses the real bundled import + export workers.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import * as XLSX from 'xlsx'
import { DatabaseService } from '../../../src/main/database/DatabaseService'
import { ExportWorkerClient } from '../../../src/main/workers/export-worker-client'
import type { CohortSearchParams } from '../../../src/shared/types/cohort'
import type { MainMessage, WorkerMessage } from '../../../src/shared/types/import-worker'
import { bundleWorker } from '../../utils/bundle-worker'

const ALL_VARIANTS: CohortSearchParams = { genome_build: 'GRCh38' }
const VCF = resolve(process.cwd(), 'tests/test-data/vcf/single-sample.snpeff.vcf.gz')

function importCases(workerPath: string, dbPath: string, names: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const worker = new Worker(workerPath)
    worker.on('message', (msg: WorkerMessage) => {
      if (msg.type === 'complete') {
        void worker.terminate()
        resolvePromise()
      } else if (msg.type === 'error' && msg.fileIndex === -1) {
        void worker.terminate()
        reject(new Error(msg.error))
      }
    })
    worker.postMessage({
      type: 'start',
      files: names.map((caseName) => ({
        filePath: VCF,
        caseName,
        isDuplicate: false,
        duplicateStrategy: 'skip' as const
      })),
      dbPath,
      throttleMs: 1000
    } satisfies MainMessage)
  })
}

describe('cohort export worker', () => {
  let importWorker: string
  let exportWorker: string
  let dir: string
  let db: DatabaseService

  beforeAll(async () => {
    importWorker = await bundleWorker('src/main/workers/import-worker.ts')
    exportWorker = await bundleWorker('src/main/workers/export-worker.ts')
  }, 60_000)

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-cohort-export-'))
    db = new DatabaseService(join(dir, 'test.db'))
    await importCases(importWorker, db.getPath(), ['a', 'b'])
  }, 60_000)

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes the workbook in the worker and reports progress', async () => {
    const outputFilePath = join(dir, 'cohort.xlsx')
    const progress: Array<[number, number]> = []

    const rowCount = await new Promise<number>((resolvePromise, reject) => {
      new ExportWorkerClient(exportWorker).startCohort({
        dbPath: db.getPath(),
        params: ALL_VARIANTS,
        filters: ALL_VARIANTS,
        outputFilePath,
        onProgress: (current, total) => progress.push([current, total]),
        onComplete: ({ rowCount }) => resolvePromise(rowCount),
        onError: (error) => reject(new Error(error))
      })
    })

    expect(rowCount).toBeGreaterThan(0)
    expect(existsSync(outputFilePath)).toBe(true)
    const workbook = XLSX.read(readFileSync(outputFilePath))
    expect(workbook.SheetNames).toEqual(['Cohort Variants', 'Export Info'])
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets['Cohort Variants'])
    expect(rows).toHaveLength(rowCount)
    // The matching rows are counted up front, so progress has a total.
    expect(progress[0]).toEqual([0, rowCount])
    expect(progress.at(-1)).toEqual([rowCount, rowCount])
  })

  it('labels the filters as the user set them, naming the panel instead of its regions', async () => {
    const outputFilePath = join(dir, 'cohort-filtered.xlsx')
    const shared: CohortSearchParams = {
      genome_build: 'GRCh38',
      consequences: ['MODERATE'],
      funcs: ['missense_variant']
    }
    await new Promise<number>((resolvePromise, reject) => {
      new ExportWorkerClient(exportWorker).startCohort({
        dbPath: db.getPath(),
        // The main process hands the worker the panel already resolved to regions.
        params: { ...shared, panel_intervals: [{ chr: 'chr22', start: 1, end: 51_000_000 }] },
        filters: { ...shared, active_panel_ids: [7] },
        outputFilePath,
        onProgress: () => undefined,
        onComplete: ({ rowCount }) => resolvePromise(rowCount),
        onError: (error) => reject(new Error(error))
      })
    })

    const info = XLSX.utils.sheet_to_json<string[]>(
      XLSX.read(readFileSync(outputFilePath)).Sheets['Export Info'],
      { header: 1 }
    )
    expect(info).toContainEqual(['Impact Levels', 'MODERATE'])
    expect(info).toContainEqual(['Consequences', 'missense_variant'])
    expect(info).toContainEqual(['Active Panel IDs', '7'])
    expect(info.map(([label]) => label)).not.toContain('Regions')
  })

  it('cancels by terminating the worker and reports cancellation instead of completion', async () => {
    const outcome = await new Promise<string>((resolvePromise) => {
      const client = new ExportWorkerClient(exportWorker)
      client.startCohort({
        dbPath: db.getPath(),
        params: ALL_VARIANTS,
        filters: ALL_VARIANTS,
        outputFilePath: join(dir, 'cancelled.xlsx'),
        onProgress: () => undefined,
        onComplete: () => resolvePromise('complete'),
        onError: (error) => resolvePromise(`error:${error}`),
        onCancelled: () => resolvePromise('cancelled')
      })
      client.cancel()
      expect(client.isRunning).toBe(false)
    })

    expect(outcome).toBe('cancelled')
  })

  it('cancelling one export and immediately launching another does not delete the second export temp file', async () => {
    const client = new ExportWorkerClient(exportWorker)
    const out1 = join(dir, 'cancelled-job.xlsx')
    const out2 = join(dir, 'subsequent-job.xlsx')

    client.startCohort({
      dbPath: db.getPath(),
      params: ALL_VARIANTS,
      filters: ALL_VARIANTS,
      outputFilePath: out1,
      onProgress: () => undefined,
      onComplete: () => undefined,
      onError: () => undefined,
      onCancelled: () => undefined
    })

    client.cancel()

    const outcome = await new Promise<string>((resolvePromise, reject) => {
      client.startCohort({
        dbPath: db.getPath(),
        params: ALL_VARIANTS,
        filters: ALL_VARIANTS,
        outputFilePath: out2,
        onProgress: () => undefined,
        onComplete: () => resolvePromise('complete'),
        onError: (err) => reject(new Error(err)),
        onCancelled: () => resolvePromise('cancelled')
      })
    })

    expect(outcome).toBe('complete')
    expect(existsSync(out2)).toBe(true)
  })

  it('does not delete a pre-existing .part file on cancel', async () => {
    const outputFilePath = join(dir, 'cancelled-part.xlsx')
    const existingPart = `${outputFilePath}.part`
    writeFileSync(existingPart, 'pre-existing partial file')

    await new Promise<void>((resolvePromise) => {
      const client = new ExportWorkerClient(exportWorker)
      client.startCohort({
        dbPath: db.getPath(),
        params: ALL_VARIANTS,
        filters: ALL_VARIANTS,
        outputFilePath,
        onProgress: () => undefined,
        onComplete: () => resolvePromise(),
        onError: () => resolvePromise(),
        onCancelled: () => resolvePromise()
      })
      client.cancel()
    })

    expect(existsSync(existingPart)).toBe(true)
    expect(readFileSync(existingPart, 'utf8')).toBe('pre-existing partial file')
  })

  it('calls onError with EEXIST and does not delete existing file when tempFilePath already exists', async () => {
    const outputFilePath = join(dir, 'eexist-test.xlsx')
    const existingTemp = join(dir, 'already-taken.part')
    writeFileSync(existingTemp, 'pre-existing file content')

    const client = new ExportWorkerClient(exportWorker)
    const err = await new Promise<string>((resolvePromise) => {
      client.startCohort({
        dbPath: db.getPath(),
        params: ALL_VARIANTS,
        filters: ALL_VARIANTS,
        outputFilePath,
        tempFilePath: existingTemp,
        onProgress: () => undefined,
        onComplete: () => resolvePromise('complete'),
        onError: (e) => resolvePromise(e),
        onCancelled: () => resolvePromise('cancelled')
      })
    })

    expect(err).toContain('EEXIST')
    expect(existsSync(existingTemp)).toBe(true)
    expect(readFileSync(existingTemp, 'utf8')).toBe('pre-existing file content')

    client.cancel()
    expect(existsSync(existingTemp)).toBe(true)

    await client.destroy()
    expect(existsSync(existingTemp)).toBe(true)
    expect(readFileSync(existingTemp, 'utf8')).toBe('pre-existing file content')
  })

  it('cleans up reserved temp file and invokes onError when Worker initialization throws synchronously', async () => {
    const outputFilePath = join(dir, 'fail-launch.xlsx')
    const tempFilePath = join(dir, 'fail-launch.part')

    const client = new ExportWorkerClient('invalid-worker-path')
    const err = await new Promise<string>((resolvePromise) => {
      client.startCohort({
        dbPath: db.getPath(),
        params: ALL_VARIANTS,
        filters: ALL_VARIANTS,
        outputFilePath,
        tempFilePath,
        onProgress: () => undefined,
        onComplete: () => resolvePromise('complete'),
        onError: (e) => resolvePromise(e),
        onCancelled: () => resolvePromise('cancelled')
      })
    })

    expect(err).toBeTruthy()
    expect(existsSync(tempFilePath)).toBe(false)
  })
})
