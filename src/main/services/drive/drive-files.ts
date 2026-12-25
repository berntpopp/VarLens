/**
 * File operations on paths that may be on a network drive.
 *
 * A system call on a drive that stopped answering returns when the drive is back, or
 * after a minute, or never. In the main process it would freeze every window, and in the
 * thread pool of Node it would use up one of its four threads. So they run in threads of
 * their own (`file-worker.ts`), and whoever waits for one can give up on it.
 */
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { ErrorCode } from '../../../shared/types/errors'
import type { PassphraseWrap } from '../../database/db-key-passphrase'
import { decodeWorkerError, type EncodedWorkerError } from '../../database/worker-error-codec'
import { AppError } from '../../ipc/errors'
import { mainLogger } from '../MainLogger'
import { DRIVE_FILE_TASKS, type DriveFileTask } from './drive-file-tasks'
import { keepAsStuck, leaveBehind } from './stuck-threads'

/** How long an operation may take that the user has no Cancel for. */
export const DRIVE_LIMIT_MS = 10_000

/** So many threads may hang; what is asked after that is refused at once. */
const MAX_THREADS = 16

export class DriveNotAnsweringError extends AppError {
  constructor(path: string) {
    super(
      ErrorCode.DB_ERROR,
      'The drive does not answer',
      `The drive with "${basename(path)}" does not answer. Check the connection and try again.`
    )
    this.name = 'DriveNotAnsweringError'
  }
}

const idle: Worker[] = []
let running = 0

type Tasks = typeof DRIVE_FILE_TASKS
type Result<T extends DriveFileTask> = Awaited<ReturnType<Tasks[T]>>
type Answer = { result?: unknown; error?: EncodedWorkerError }

/**
 * Runs `task` outside the main thread. The first argument of each is a path, or several. With
 * `limitMs` it rejects with DriveNotAnsweringError after that time; the operation itself
 * cannot be stopped then and may still be done later.
 */
export function onDrive<T extends DriveFileTask>(
  { task, limitMs }: { task: T; limitMs?: number },
  ...args: Parameters<Tasks[T]>
): Promise<Result<T>> {
  const workerPath = resolve(__dirname, 'file-worker.js')
  if (!existsSync(workerPath)) {
    // Unit tests run the sources, where no bundle is.
    const run = DRIVE_FILE_TASKS[task] as (...args: unknown[]) => Result<T>
    return Promise.resolve().then(() => run(...args))
  }
  const path = [args[0]].flat()[0]
  if (running >= MAX_THREADS) return Promise.reject(new DriveNotAnsweringError(path))

  const worker = idle.pop() ?? new Worker(workerPath)
  worker.unref()
  running++
  const isAnswered = keepAsStuck()
  let timer: ReturnType<typeof setTimeout> | undefined
  let isAlive = true

  const answer = new Promise<Result<T>>((done, fail) => {
    const died = (error: Error): void => {
      isAlive = false
      fail(error)
    }
    const listeners = {
      message: ({ result, error }: Answer): void => {
        if (error === undefined) done(result as Result<T>)
        else fail(decodeWorkerError(error))
        // Not `removeAllListeners`: Worker has listeners of its own, and is deaf without them.
        for (const [event, listener] of Object.entries(listeners)) worker.off(event, listener)
      },
      error: died,
      exit: (code: number) => died(new Error(`The file worker exited with code ${code}`))
    }
    for (const [event, listener] of Object.entries(listeners)) worker.on(event, listener)
    worker.postMessage({ task, args })
  }).finally(() => {
    running--
    isAnswered()
    if (isAlive && idle.length === 0) idle.push(worker)
    else leaveBehind(worker)
  })
  if (limitMs === undefined) return answer
  answer.catch(() => undefined)
  return Promise.race([
    answer,
    new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new DriveNotAnsweringError(path)), limitMs)
    })
  ]).finally(() => clearTimeout(timer))
}

/** Rejects when the drive with this file does not answer in time. The file need not exist. */
export async function assertDriveAnswers(path: string, limitMs = DRIVE_LIMIT_MS): Promise<void> {
  try {
    await onDrive({ task: 'touch', limitMs }, path)
  } catch (error) {
    if (error instanceof DriveNotAnsweringError) throw error
    // An error is an answer too; what comes next reports it.
  }
}

/**
 * Next to the database, for its recovery on another computer. False when that failed (disk
 * full, a drive that does not answer): the passphrase works on this computer all the same.
 */
export async function tryWriteRecoverySidecar(
  dbPath: string,
  passWrap: PassphraseWrap
): Promise<boolean> {
  try {
    await onDrive({ task: 'writeRecoverySidecar', limitMs: DRIVE_LIMIT_MS }, dbPath, passWrap)
    return true
  } catch (error) {
    mainLogger.warn(
      `Failed to write a recovery sidecar: ${error instanceof Error ? error.message : String(error)}`,
      'database'
    )
    return false
  }
}

/** Of a database that was not created, or is gone. Best effort. */
export async function dropRecoverySidecar(dbPath: string): Promise<void> {
  try {
    await onDrive({ task: 'removeRecoverySidecar', limitMs: DRIVE_LIMIT_MS }, dbPath)
  } catch (error) {
    mainLogger.warn(
      `Failed to remove a recovery sidecar: ${error instanceof Error ? error.message : String(error)}`,
      'database'
    )
  }
}
