/**
 * File operations on paths that may be on a network drive.
 *
 * A system call on a drive that stopped answering returns when the drive is back, or
 * after a minute, or never. In the main process it would freeze every window, and in the
 * thread pool of Node it would use up one of its four threads. So they run in threads of
 * their own (`file-worker.ts`), and whoever waits for one can give up on it.
 */
import { existsSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { ErrorCode } from '../../../shared/types/errors'
import type { PassphraseWrap } from '../../database/db-key-passphrase'
import { decodeWorkerError, type EncodedWorkerError } from '../../database/worker-error-codec'
import { AppError } from '../../ipc/errors'
import { mainLogger } from '../MainLogger'
import { giveUpChange, isGivenUp, newChangeGate, type ChangeGate } from './change-gate'
import { DRIVE_FILE_TASKS, type DriveFileTask } from './drive-file-tasks'
import { keepAsStuck, leaveBehind } from './stuck-threads'

/** How long an operation may take that the user has no Cancel for. */
export const DRIVE_LIMIT_MS = 10_000

/** So many threads may hang for one folder; what is asked there after that is refused at once. */
const MAX_THREADS = 16

/** Tasks that change something. All others on the same path wait until such a one is over. */
const CHANGES: ReadonlySet<DriveFileTask> = new Set([
  'writeRecoverySidecar',
  'removeRecoverySidecar',
  'removeRekeyLeftovers',
  'removeNewDatabase',
  'deleteDatabase',
  'deleteBackup',
  'writeTextFile'
])

export class DriveNotAnsweringError extends AppError {
  /** `hasBegun`: a change that nobody can stop any more. */
  constructor(
    path: string,
    readonly hasBegun = false
  ) {
    const drive = `The drive with "${basename(path)}" does not answer.`
    super(
      ErrorCode.DB_ERROR,
      'The drive does not answer',
      hasBegun
        ? `${drive} The change had already begun and may still be finished when it answers again.`
        : `${drive} Check the connection and try again.`
    )
    this.name = 'DriveNotAnsweringError'
  }
}

let workerPathOverride: string | undefined

/** Test hook: point at a worker (undefined restores the default). */
export function setFileWorkerPathForTesting(path: string | undefined): void {
  workerPathOverride = path
}

const idle: Worker[] = []
/** How many threads work, by folder. */
const running = new Map<string, number>()
/** Changes that are not over, by path, also those that nobody waits for any more. */
const changes = new Map<string, Promise<unknown>>()

/** Settles when the last change of that file is over; missing when there is none. */
export const changeOn = (path: string): Promise<unknown> | undefined => changes.get(path)

type Tasks = typeof DRIVE_FILE_TASKS
type Args<T extends DriveFileTask> = Parameters<Tasks[T]>
type Result<T extends DriveFileTask> = Awaited<ReturnType<Tasks[T]>>
/** Main → file worker. */
export type FileWorkerRequest = { task: DriveFileTask; args: unknown[]; gate: ChangeGate }
type Answer = { result?: unknown; error?: EncodedWorkerError }

/** A task that runs outside the main thread. */
interface Started<T extends DriveFileTask> {
  answer: Promise<Result<T>>
  /** Nobody waits any more: a change that has not begun is not made. Returns what to say. */
  giveUp: () => Error
}

/**
 * Runs `task` outside the main thread. The first argument of each is a path, or several. With
 * `limitMs` it rejects with DriveNotAnsweringError after that time.
 */
export function onDrive<T extends DriveFileTask>(
  { task, limitMs }: { task: T; limitMs?: number },
  ...args: Args<T>
): Promise<Result<T>> {
  const { answer, giveUp } = startOnDrive(task, ...args)
  return limitMs === undefined ? answer : within(limitMs, answer, giveUp)
}

export function startOnDrive<T extends DriveFileTask>(task: T, ...args: Args<T>): Started<T> {
  const path = [args[0]].flat()[0]
  const workerPath = workerPathOverride ?? resolve(__dirname, 'file-worker.js')
  if (!existsSync(workerPath)) {
    // Unit tests run the sources, where no bundle is.
    const run = DRIVE_FILE_TASKS[task] as (...args: unknown[]) => Result<T>
    const answer = Promise.resolve().then(() => run(...args))
    return { answer, giveUp: () => new DriveNotAnsweringError(path) }
  }
  const gate = newChangeGate()
  const run = (): Promise<Result<T>> => {
    if (isGivenUp(gate)) return Promise.reject(new DriveNotAnsweringError(path))
    return runInThread<T>(workerPath, path, { task, args, gate })
  }
  // The question whether the drive answers is not about this file.
  const before = task === 'touch' ? undefined : changes.get(path)
  const answer = before === undefined ? run() : before.then(run)
  if (CHANGES.has(task)) {
    const isOver = answer
      .catch(() => undefined)
      .finally(() => {
        if (changes.get(path) === isOver) changes.delete(path)
      })
    changes.set(path, isOver)
  }
  return {
    answer,
    giveUp: () => new DriveNotAnsweringError(path, !giveUpChange(gate) && CHANGES.has(task))
  }
}

function runInThread<T extends DriveFileTask>(
  workerPath: string,
  path: string,
  request: FileWorkerRequest
): Promise<Result<T>> {
  const folder = dirname(path)
  const others = running.get(folder) ?? 0
  if (others >= MAX_THREADS) return Promise.reject(new DriveNotAnsweringError(path))

  const worker = idle.pop() ?? new Worker(workerPath)
  worker.unref()
  running.set(folder, others + 1)
  const isAnswered = keepAsStuck()
  let isAlive = true

  return new Promise<Result<T>>((done, fail) => {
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
    worker.postMessage(request)
  }).finally(() => {
    const left = (running.get(folder) ?? 1) - 1
    if (left === 0) running.delete(folder)
    else running.set(folder, left)
    isAnswered()
    if (isAlive && idle.length === 0) idle.push(worker)
    else leaveBehind(worker)
  })
}

async function within<T>(limitMs: number, work: Promise<T>, giveUp: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  work.catch(() => undefined)
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(giveUp()), limitMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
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

/**
 * Of a database that was not created or encrypted, or is gone. Best effort, but it is still
 * done when the drive answers after the limit, and after a sidecar that is written so late.
 */
export async function dropRecoverySidecar(dbPath: string): Promise<void> {
  try {
    const { answer } = startOnDrive('removeRecoverySidecar', dbPath)
    await within(DRIVE_LIMIT_MS, answer, () => new DriveNotAnsweringError(dbPath))
  } catch (error) {
    mainLogger.warn(
      `Failed to remove a recovery sidecar: ${error instanceof Error ? error.message : String(error)}`,
      'database'
    )
  }
}
