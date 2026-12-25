import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseService } from '../../database/DatabaseService'
import type { StorageWriteExecutor, StorageWriteTask } from '../write-executor'
import {
  runSessionWrite,
  type SessionWrite,
  type SessionWriteArgs,
  type SessionWriteResult
} from '../../database/session-writes'
import { executeSqliteWriteTask } from './sqlite-write-dispatch'
import { WriteWorkerClient } from './WriteWorkerClient'
import {
  applyAuthWrite,
  type AuthWriteOp,
  type AuthWriteResult
} from '../../services/auth/auth-writes'
import {
  currentRequestActor,
  runWithRequestContext,
  type RequestActor
} from '../../security/request-context'

export interface SqliteWriteExecutorOptions {
  /**
   * Path to the bundled write worker. Defaults to `write-worker.js` next to
   * the main bundle; `null` forces in-process execution (unit tests).
   */
  workerPath?: string | null
}

function defaultWorkerPath(): string | null {
  const candidate = resolve(__dirname, 'write-worker.js')
  // Vitest runs the TypeScript sources, where no bundle exists: fall back to
  // in-process execution there. Packaged/dev builds always ship the bundle.
  return existsSync(candidate) ? candidate : null
}

/**
 * SQLite `StorageWriteExecutor`.
 *
 * Writes are serialised (one in flight, FIFO) and, in the built app, executed
 * by the single writer thread (`write-worker.ts`), so the Electron main thread
 * never runs a write statement or waits on a SQLite lock for one.
 */
export class SqliteWriteExecutor implements StorageWriteExecutor {
  private writeTail: Promise<void> = Promise.resolve()
  /** Fails a write that is still waiting for its turn; it is not done later either. */
  private readonly waiting = new Set<(error: Error) => void>()
  /** While the drive of the database does not answer: every write fails with it at once. */
  private refusal: Error | null = null
  private readonly worker: WriteWorkerClient | null

  constructor(
    private readonly databaseService: DatabaseService,
    options: SqliteWriteExecutorOptions = {}
  ) {
    const workerPath = options.workerPath === undefined ? defaultWorkerPath() : options.workerPath
    this.worker =
      workerPath === null
        ? null
        : new WriteWorkerClient(workerPath, () => ({
            dbPath: databaseService.getPath(),
            encryptionKey: databaseService.getEncryptionKey()
          }))
  }

  /** True when writes run on the dedicated writer thread. */
  get usesWorker(): boolean {
    return this.worker !== null
  }

  execute(task: StorageWriteTask): Promise<unknown> {
    // Capture authenticated actor synchronously before promise-queueing or crossing
    // into `write-worker.ts`, where AsyncLocalStorage does not propagate (F-14).
    const actor = currentRequestActor()
    return this.enqueue(() => this.executeTask(task, actor))
  }

  /** Desktop auth writes (login bookkeeping, user admin) on the same FIFO writer. */
  executeAuthWrite(op: AuthWriteOp): Promise<AuthWriteResult> {
    return this.enqueue(async () =>
      this.worker !== null
        ? ((await this.worker.runAuth(op)) as AuthWriteResult)
        : applyAuthWrite(this.databaseService.database, op)
    )
  }

  /** A write of the main process itself; use `writeDb`. */
  executeSessionWrite<T extends SessionWrite>(
    name: T,
    args: SessionWriteArgs<T>
  ): Promise<SessionWriteResult<T>> {
    return this.enqueue(async () =>
      this.worker !== null
        ? ((await this.worker.runWrite(
            name,
            args as SessionWriteArgs<SessionWrite>
          )) as SessionWriteResult<T>)
        : runSessionWrite(this.databaseService, name, args)
    )
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    if (this.refusal !== null) return Promise.reject(this.refusal)
    return new Promise<T>((done, fail) => {
      this.waiting.add(fail)
      this.writeTail = this.writeTail.then(async () => {
        if (!this.waiting.delete(fail)) return
        await run().then(done, fail)
      })
    })
  }

  /**
   * The drive does not answer. What was not sent to the writer thread yet fails with
   * `error` and is never done; the one write that was sent stays unanswered until the
   * drive, or `giveUp`, answers it.
   */
  refuse(error: Error): void {
    this.refusal = error
    for (const fail of this.waiting) fail(error)
    this.waiting.clear()
  }

  /**
   * The drive answers again. Later writes wait for the one that hung, so that they come
   * after it, and get a connection of their own: the old one may be broken for good.
   */
  resume(hungFor: Error, limitMs: number): void {
    this.refusal = null
    const timer = setTimeout(() => this.worker?.giveUp(hungFor), limitMs)
    this.enqueue(async () => {
      clearTimeout(timer)
      await this.worker?.close()
    }).catch(() => undefined)
  }

  /** Without waiting for a thread that hangs: nobody may write here any more. */
  giveUp(unsent: Error, unconfirmed: Error): void {
    this.refuse(unsent)
    this.worker?.giveUp(unconfirmed)
  }

  /**
   * Run `operation` in the write queue with the writer thread stopped: queued
   * writes drain first, later ones wait behind it, and the writer's connection
   * is closed for its duration. The next write respawns the thread, re-reading
   * the encryption key (this is how a re-key reaches the writer).
   */
  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      await this.worker?.close()
      return operation()
    })
  }

  /** Stop the writer thread after the queued writes drain. The next write respawns it. */
  async close(): Promise<void> {
    await this.writeTail
    await this.worker?.close()
  }

  private executeTask(task: StorageWriteTask, actor?: RequestActor): Promise<unknown> {
    if (this.worker !== null) return this.worker.run(task, actor)
    if (actor !== undefined) {
      return runWithRequestContext({ actor, runtime: 'desktop' }, () =>
        executeSqliteWriteTask(this.databaseService, task)
      )
    }
    return executeSqliteWriteTask(this.databaseService, task)
  }
}
