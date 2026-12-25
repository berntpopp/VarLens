import { Worker } from 'worker_threads'
import { mainLogger } from '../../services/MainLogger'
import { giveUpChange, newChangeGate, reopenGate } from '../../services/drive/change-gate'
import { leaveBehind } from '../../services/drive/stuck-threads'
import type { SessionWrite, SessionWriteArgs } from '../../database/session-writes'
import { decodeWorkerError } from '../../database/worker-error-codec'
import {
  isCommitGated,
  type WriteWorkerData,
  type WriteWorkerRequest,
  type WriteWorkerResponse
} from '../../workers/write-worker-protocol'
import type { StorageWriteTask } from '../write-executor'
import type { AuthWriteOp } from '../../services/auth/auth-writes'
import type { RequestActor } from '../../security/request-context'

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/**
 * Main-thread handle to the single SQLite writer thread. The worker is
 * spawned lazily on the first write and respawned after a crash; `close()`
 * terminates it (session close, re-key).
 */
export class WriteWorkerClient {
  private worker: Worker | null = null
  private gate = newChangeGate()
  private nextId = 1
  private readonly pending = new Map<number, Pending>()

  constructor(
    private readonly workerPath: string,
    private readonly getWorkerData: () => Omit<WriteWorkerData, 'gate'>
  ) {}

  run(task: StorageWriteTask, actor?: RequestActor): Promise<unknown> {
    return this.post((id) => (actor !== undefined ? { id, task, actor } : { id, task }))
  }

  runAuth(auth: AuthWriteOp): Promise<unknown> {
    return this.post((id) => ({ id, auth }))
  }

  runWrite(write: SessionWrite, args: SessionWriteArgs<SessionWrite>): Promise<unknown> {
    return this.post((id) => ({ id, write, args }))
  }

  private post(build: (id: number) => WriteWorkerRequest): Promise<unknown> {
    const worker = this.ensureWorker()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      const request = build(id)
      reopenGate(this.gate, isCommitGated(request))
      worker.postMessage(request)
    })
  }

  async close(): Promise<void> {
    const worker = this.worker
    this.worker = null
    if (worker === null) return
    this.failPending(new Error('SQLite write worker closed'))
    await worker.terminate()
  }

  /**
   * Without waiting for a thread that hangs. The write that it was sent is answered with
   * `unsaved` if it is not stored later either. If it may be, with `unconfirmed`, and the
   * promise resolves when that is over.
   */
  giveUp(unsaved: Error, unconfirmed: Error): Promise<void> | null {
    if (this.giveUpUnsaved(unsaved)) return null
    const worker = this.worker!
    this.discard(worker, unconfirmed)
    return leaveBehind(worker)
  }

  /** The same, but does nothing and returns false if the write is being stored just now. */
  giveUpUnsaved(error: Error): boolean {
    const worker = this.worker
    if (worker === null) return true
    if (this.pending.size > 0 && !giveUpChange(this.gate)) return false
    this.discard(worker, error)
    void leaveBehind(worker)
    return true
  }

  private ensureWorker(): Worker {
    if (this.worker !== null) return this.worker

    this.gate = newChangeGate()
    const workerData: WriteWorkerData = { ...this.getWorkerData(), gate: this.gate }
    const worker = new Worker(this.workerPath, { workerData })
    worker.on('message', (response: WriteWorkerResponse) => {
      const entry = this.pending.get(response.id)
      if (entry === undefined) return
      this.pending.delete(response.id)
      if (response.ok) entry.resolve(response.result)
      else entry.reject(decodeWorkerError(response.error))
    })
    worker.on('error', (error: Error) => {
      mainLogger.error(`SQLite write worker error: ${error.message}`, 'WriteWorkerClient')
      this.discard(worker, error)
    })
    worker.on('exit', (code) => {
      if (this.worker === worker) {
        mainLogger.warn(`SQLite write worker exited (code ${code})`, 'WriteWorkerClient')
        this.discard(worker, new Error(`SQLite write worker exited with code ${code}`))
      }
    })
    // The writer must never keep the app alive on quit.
    worker.unref()
    this.worker = worker
    return worker
  }

  private discard(worker: Worker, error: Error): void {
    if (this.worker !== worker) return
    this.worker = null
    this.failPending(error)
  }

  private failPending(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }
}
