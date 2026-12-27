/**
 * Notices that the drive with the open database stopped answering, and that it answers
 * again. It asks the drive in a thread of its own (drive-files.ts) every two seconds;
 * the main process only counts how long the answer takes.
 */
import { dirname } from 'node:path'
import type { DatabaseDriveState } from '../../../shared/ipc/domains/database'
import type { DRIVE_FILE_TASKS, DriveFileTask } from './drive-file-tasks'
import { DriveNotAnsweringError, onDrive, startOnDrive } from './drive-files'

export type DriveState = DatabaseDriveState

const TICK_MS = 1_000
/** Ticks after an answer until the next question. */
const PAUSE = 2
/** Ticks without an answer: a disk that was asleep takes up to ten seconds to start. */
const SLOW_AFTER = 5
const LOST_AFTER = 15
/** So much longer while an import or the like keeps the drive busy, or after the computer slept. */
const PATIENCE = 3
/** A tick this late: the computer slept, and its network needs time to come back. */
const SLEPT_MS = 5_000
/** Answers in a row that say that the folder is gone, or that the server cannot be reached. */
const FAILURES = 3

export interface DriveWatchOptions {
  readonly onChange: (state: DriveState) => void
  /** Whether something works on the database that may keep the drive busy. */
  isBusy?: () => boolean
  /** Instead of `touch` alone. */
  ask?: (path: string) => Promise<void>
}

export const touch = (path: string): Promise<void> => onDrive({ task: 'touch' }, path)

export class DriveWatch {
  state: DriveState = 'answers'
  private readonly timer: ReturnType<typeof setInterval>
  private lastTick = Date.now()
  private isAsking = false
  /** Since the last answer or question, in ticks: time in which the computer slept is no wait. */
  private waited = 0
  private failures = 0
  private hasSlept = false
  private isStopped = false
  private onLost: Array<() => void> = []

  constructor(
    readonly path: string,
    private readonly options: DriveWatchOptions
  ) {
    this.timer = setInterval(() => this.tick(), TICK_MS)
    this.timer.unref()
  }

  stop(): void {
    clearInterval(this.timer)
    this.isStopped = true
  }

  /** Calls `run` when the drive is lost for the next time, or now if it is. */
  onceLost(run: () => void): void {
    if (this.state === 'lost') run()
    else this.onLost.push(run)
  }

  /** Something on the file is known to hang although the drive may answer otherwise. */
  lose(): void {
    this.change('lost')
  }

  private tick(): void {
    const now = Date.now()
    if (now - this.lastTick > SLEPT_MS) {
      this.hasSlept = true
      this.waited = 0
    }
    this.lastTick = now
    this.waited++
    if (!this.isAsking) {
      if (this.waited >= PAUSE) this.ask()
      return
    }
    const isBusy = this.options.isBusy?.() === true
    const patience = this.hasSlept || isBusy ? PATIENCE : 1
    if (this.waited >= LOST_AFTER * patience) this.change('lost')
    else if (this.waited >= SLOW_AFTER * patience && this.state === 'answers') this.change('slow')
  }

  private ask(): void {
    this.isAsking = true
    this.waited = 0
    const ask = this.options.ask ?? touch
    ask(this.path).then(
      () => this.answered(true),
      () => this.answered(false)
    )
  }

  private answered(isThere: boolean): void {
    this.isAsking = false
    this.waited = 0
    this.failures = isThere ? 0 : this.failures + 1
    if (isThere) {
      this.hasSlept = false
      this.change('answers')
    } else if (this.failures >= FAILURES * (this.hasSlept ? PATIENCE : 1)) this.change('lost')
  }

  private change(state: DriveState): void {
    if (this.isStopped || this.state === state) return
    this.state = state
    this.options.onChange(state)
    if (state !== 'lost') return
    const waiting = this.onLost
    this.onLost = []
    for (const run of waiting) run()
  }
}

/** `work` on files, or an error when the drive of one is lost before that is done. */
export async function whileDriveAnswers<T>(
  files: string | string[],
  work: Promise<T>,
  notAnswering: (path: string) => Error = (path) => new DriveNotAnsweringError(path)
): Promise<T> {
  const ofEachFolder = new Map([files].flat().map((path) => [dirname(path), path]))
  const watches: DriveWatch[] = []
  const isLost = new Promise<never>((_, fail) => {
    for (const path of ofEachFolder.values()) {
      const onChange = (state: DriveState): void => {
        if (state === 'lost') fail(notAnswering(path))
      }
      watches.push(new DriveWatch(path, { onChange }))
    }
  })
  try {
    return await Promise.race([work, isLost])
  } finally {
    for (const watch of watches) watch.stop()
  }
}

/** Runs `task` for as long as that takes, but gives up when the drive is lost meanwhile. */
export function onDriveWhileItAnswers<T extends DriveFileTask>(
  task: T,
  ...args: Parameters<(typeof DRIVE_FILE_TASKS)[T]>
): ReturnType<typeof onDrive<T>> {
  const { answer, giveUp } = startOnDrive(task, ...args)
  return whileDriveAnswers(args[0], answer, giveUp)
}
