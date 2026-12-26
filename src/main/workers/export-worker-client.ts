import { Worker } from 'worker_threads'
import { resolve } from 'path'
import type {
  ExportMainMessage,
  ExportWorkerMessage,
  ExportCompletion
} from '../../shared/types/export-worker'
import type { CaseExportFilters } from '../../shared/export/filter-summary'
import type { CohortSearchParams } from '../../shared/types/cohort'
import { giveUpChange, newChangeGate, type ChangeGate } from '../services/drive/change-gate'
import { onDrive } from '../services/drive/drive-files'
import { keepAsStuck } from '../services/drive/stuck-threads'
import { mainLogger } from '../services/MainLogger'
import { defaultExportTempFilePath } from './export-pipeline'

/** How long the end of an export is waited for; a drive that does not answer takes longer. */
const END_LIMIT_MS = 2_000

/** One export, from the reservation of its temporary file to the end of its thread. */
interface Run {
  hooks: ExportWorkerHooks
  worker: Worker | null
  /** Null while there is none to remove. */
  tempFilePath: string | null
  /** Told before the finished file is moved into place. */
  gate: ChangeGate
  isOver: AbortController
}

/** Outcome hooks shared by every export kind. */
export interface ExportWorkerHooks {
  onProgress: (current: number, total: number) => void
  onComplete: (result: ExportCompletion) => void
  onError: (error: string) => void
  /**
   * Fired instead of onComplete/onError when {@link ExportWorkerClient.cancel} ran.
   * `mayBeFinished`: too late to stop it, but its drive does not answer.
   */
  onCancelled?: (mayBeFinished: boolean) => void
}

export interface ExportWorkerCallbacks extends ExportWorkerHooks {
  dbPath: string
  encryptionKey?: string
  compiledSql: string
  compiledParams: readonly unknown[]
  outputFilePath: string
  tempFilePath?: string
  caseName: string
  filters: CaseExportFilters
}

export interface CohortExportWorkerParams extends ExportWorkerHooks {
  dbPath: string
  encryptionKey?: string
  params: CohortSearchParams
  /** The filters as the user set them, for the info sheet. */
  filters: CohortSearchParams
  outputFilePath: string
  tempFilePath?: string
}

export class ExportWorkerClient {
  private run: Run | null = null
  private readonly workerPath: string

  constructor(workerPath?: string) {
    this.workerPath = workerPath ?? resolve(__dirname, 'export-worker.js')
  }

  get isRunning(): boolean {
    return this.run !== null
  }

  /** Variant export (pre-compiled SQL → CSV/XLSX). */
  start(callbacks: ExportWorkerCallbacks): void {
    this.launch(
      {
        type: 'start',
        dbPath: callbacks.dbPath,
        encryptionKey: callbacks.encryptionKey,
        compiledSql: callbacks.compiledSql,
        compiledParams: callbacks.compiledParams,
        outputFilePath: callbacks.outputFilePath,
        tempFilePath: callbacks.tempFilePath,
        caseName: callbacks.caseName,
        filters: callbacks.filters,
        format: callbacks.outputFilePath.toLowerCase().endsWith('.csv') ? 'csv' : 'xlsx'
      },
      callbacks
    )
  }

  /** Cohort export (cohort query + XLSX build, all inside the worker). */
  startCohort(options: CohortExportWorkerParams): void {
    this.launch(
      {
        type: 'start-cohort',
        dbPath: options.dbPath,
        encryptionKey: options.encryptionKey,
        params: options.params,
        filters: options.filters,
        outputFilePath: options.outputFilePath,
        tempFilePath: options.tempFilePath
      },
      options
    )
  }

  private launch(message: ExportMainMessage, hooks: ExportWorkerHooks): void {
    if (this.run !== null) throw new Error('Export worker is already running')
    const isOver = new AbortController()
    this.run = { hooks, worker: null, tempFilePath: null, gate: newChangeGate(), isOver }
    void this.begin(this.run, message)
  }

  private async begin(run: Run, message: ExportMainMessage): Promise<void> {
    const { outputFilePath } = message
    const tempFilePath = message.tempFilePath ?? defaultExportTempFilePath(outputFilePath)
    try {
      const reserved = await onDrive({ task: 'reserveExportFile' }, outputFilePath, tempFilePath)
      if (reserved !== null) run.tempFilePath = tempFilePath
      if (this.run !== run) return await discard(run) // Cancelled meanwhile.
      run.worker = this.spawn(run)
      run.worker.postMessage({
        ...message,
        gate: run.gate,
        ...(reserved !== null ? { tempFilePath, tempFilePrecreated: reserved } : {})
      })
    } catch (error) {
      if (this.run !== run) return
      await this.end(run)
      run.hooks.onError(error instanceof Error ? error.message : String(error))
    }
  }

  private spawn(run: Run): Worker {
    const { hooks } = run
    const worker = new Worker(this.workerPath)
    const fail = (error: string): void => {
      if (this.run !== run) return
      void this.end(run)
      hooks.onError(error)
    }

    worker.on('message', (msg: ExportWorkerMessage) => {
      if (this.run !== run) return
      switch (msg.type) {
        case 'progress':
          hooks.onProgress(msg.current, msg.total)
          break
        case 'complete':
          run.tempFilePath = null
          void this.end(run)
          hooks.onComplete({
            filePath: msg.filePath,
            rowCount: msg.rowCount,
            ...(msg.truncated === true ? { truncated: true, totalCount: msg.totalCount } : {})
          })
          break
        case 'error':
          fail(msg.error)
          break
      }
    })

    worker.on('error', (err: Error) => {
      if (this.run === run) {
        mainLogger.error(`Export worker error: ${err.message}`, 'ExportWorkerClient')
      }
      fail(err.message)
    })

    worker.on('exit', (code) => {
      if (this.run !== run || code === 0) return
      mainLogger.error(`Export worker exited with code ${code}`, 'ExportWorkerClient')
      fail(`Export worker exited with code ${code}`)
    })
    return worker
  }

  /**
   * Cancel the export by terminating the worker. The query and workbook
   * build run synchronously inside the worker, so termination (not a
   * message) is the cancellation mechanism.
   */
  async cancel(): Promise<void> {
    const { run } = this
    if (run === null) return
    const mayBeFinished = !giveUpChange(run.gate)
    if (mayBeFinished) {
      // It is only moved into place now, which is over in no time unless the drive hangs.
      await withinLimit(new Promise((done) => run.isOver.signal.addEventListener('abort', done)))
      if (this.run !== run) return
    }
    const isOver = this.end(run)
    run.hooks.onCancelled?.(mayBeFinished)
    if (!mayBeFinished) await isOver
  }

  /** Resolves when nothing is left of the export, or when its drive takes too long for that. */
  private async end(run: Run): Promise<void> {
    if (this.run === run) this.run = null
    run.isOver.abort()
    await withinLimit(discard(run))
  }

  async destroy(): Promise<void> {
    if (this.run !== null) await this.end(this.run)
  }
}

async function withinLimit(work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, END_LIMIT_MS)
  })
  await Promise.race([work, limit])
  clearTimeout(timer)
}

/** Takes for ever when the drive never answers again. */
async function discard({ worker, tempFilePath }: Run): Promise<void> {
  const isOver = keepAsStuck()
  try {
    await worker?.terminate()
    if (tempFilePath !== null) await onDrive({ task: 'removeFile' }, tempFilePath)
  } catch (error) {
    mainLogger.warn(
      `Failed to clean up after an export: ${error instanceof Error ? error.message : String(error)}`,
      'ExportWorkerClient'
    )
  } finally {
    isOver()
  }
}
