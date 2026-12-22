import { Worker } from 'worker_threads'
import { resolve } from 'path'
import { closeSync, fchmodSync, fstatSync, openSync, rmSync, statSync } from 'node:fs'
import type {
  ExportMainMessage,
  ExportWorkerMessage,
  ExportCompletion
} from '../../shared/types/export-worker'
import type { CaseExportFilters } from '../../shared/export/filter-summary'
import type { CohortSearchParams } from '../../shared/types/cohort'
import { mainLogger } from '../services/MainLogger'
import { defaultExportTempFilePath, isDevicePath } from './export-pipeline'

/** Outcome hooks shared by every export kind. */
export interface ExportWorkerHooks {
  onProgress: (current: number, total: number) => void
  onComplete: (result: ExportCompletion) => void
  onError: (error: string) => void
  /** Fired instead of onComplete/onError when {@link ExportWorkerClient.cancel} ran. */
  onCancelled?: () => void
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
  private worker: Worker | null = null
  private hooks: ExportWorkerHooks | null = null
  private currentTempFilePath: string | null = null
  private readonly workerPath: string

  constructor(workerPath?: string) {
    this.workerPath = workerPath ?? resolve(__dirname, 'export-worker.js')
  }

  get isRunning(): boolean {
    return this.worker !== null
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
    if (this.worker !== null) {
      throw new Error('Export worker is already running')
    }

    const isDevice = isDevicePath(message.outputFilePath)
    let tempFilePath: string | undefined
    let tempFilePrecreated: { dev: number; ino: number } | undefined

    if (!isDevice) {
      tempFilePath = message.tempFilePath ?? defaultExportTempFilePath(message.outputFilePath)
      let targetMode = 0o600
      try {
        targetMode = statSync(message.outputFilePath).mode & 0o777
      } catch {
        // Destination does not exist yet; default to 0o600
      }
      try {
        const fd = openSync(tempFilePath, 'wx', targetMode)
        this.currentTempFilePath = tempFilePath
        try {
          fchmodSync(fd, targetMode)
          const stat = fstatSync(fd)
          tempFilePrecreated = { dev: stat.dev, ino: stat.ino }
        } finally {
          closeSync(fd)
        }
      } catch (err) {
        this.cleanupTempFile()
        hooks.onError((err as Error).message)
        return
      }
    }

    this.hooks = hooks

    try {
      const worker = new Worker(this.workerPath)
      this.worker = worker

      worker.on('message', (msg: ExportWorkerMessage) => {
        if (this.worker !== worker) return
        switch (msg.type) {
          case 'progress':
            hooks.onProgress(msg.current, msg.total)
            break
          case 'complete':
            this.currentTempFilePath = null
            this.cleanup()
            hooks.onComplete({
              filePath: msg.filePath,
              rowCount: msg.rowCount,
              ...(msg.truncated === true ? { truncated: true, totalCount: msg.totalCount } : {})
            })
            break
          case 'error':
            this.cleanup()
            hooks.onError(msg.error)
            break
        }
      })

      worker.on('error', (err: Error) => {
        if (this.worker !== worker) return
        mainLogger.error(`Export worker error: ${err.message}`, 'ExportWorkerClient')
        this.cleanup()
        hooks.onError(err.message)
      })

      worker.on('exit', (code) => {
        if (this.worker !== worker) return
        if (code !== 0) {
          mainLogger.error(`Export worker exited with code ${code}`, 'ExportWorkerClient')
          this.cleanup()
          hooks.onError(`Export worker exited with code ${code}`)
        }
      })

      worker.postMessage({
        ...message,
        ...(tempFilePath !== undefined ? { tempFilePath, tempFilePrecreated } : {})
      })
    } catch (err) {
      if (this.worker !== null) {
        try {
          void this.worker.terminate()
        } catch {
          // ignore
        }
        this.worker = null
      }
      this.hooks = null
      this.cleanupTempFile()
      hooks.onError(err instanceof Error ? err.message : String(err))
      return
    }
  }

  /**
   * Cancel the export by terminating the worker. The query and workbook
   * build run synchronously inside the worker, so termination (not a
   * message) is the cancellation mechanism.
   */
  cancel(): void {
    const hooks = this.hooks
    if (this.worker === null) return
    this.cleanup()
    hooks?.onCancelled?.()
  }

  private cleanupTempFile(): void {
    const tempPath = this.currentTempFilePath
    this.currentTempFilePath = null
    if (tempPath !== null) {
      try {
        rmSync(tempPath, { force: true })
      } catch {
        // ignore cleanup errors
      }
    }
  }

  private cleanup(): void {
    this.hooks = null
    const worker = this.worker
    const tempToClean = this.currentTempFilePath
    this.worker = null
    this.currentTempFilePath = null
    if (worker !== null) {
      worker
        .terminate()
        .catch((err: Error) => {
          // Worker may already be terminated (e.g. after 'exit' event)
          mainLogger.warn(`Export worker terminate failed: ${err.message}`, 'ExportWorkerClient')
        })
        .finally(() => {
          if (tempToClean !== null) {
            try {
              rmSync(tempToClean, { force: true })
            } catch {
              // ignore cleanup errors
            }
          }
        })
    } else if (tempToClean !== null) {
      try {
        rmSync(tempToClean, { force: true })
      } catch {
        // ignore cleanup errors
      }
    }
  }

  async destroy(): Promise<void> {
    this.hooks = null
    const worker = this.worker
    const tempToClean = this.currentTempFilePath
    this.worker = null
    this.currentTempFilePath = null
    if (tempToClean !== null) {
      try {
        rmSync(tempToClean, { force: true })
      } catch {
        // ignore
      }
    }
    if (worker !== null) {
      try {
        await worker.terminate()
      } catch {
        // ignore
      }
    }
  }
}
