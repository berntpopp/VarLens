import { holdCompoundHetFill } from '../../storage/compound-het-fill'
import type { StorageSession } from '../../storage/session'
import { mainLogger } from '../MainLogger'
import { DriveNotAnsweringError } from './drive-files'
import type { DriveWatch } from './drive-watch'
import { keepAsStuck } from './stuck-threads'

/** How long the closing of the database before is waited for; it goes on after that. */
const CLOSE_LIMIT_MS = 5_000

/**
 * Work on database files that goes on although nobody waits for it: sessions that are
 * closed, and what hung when its drive was lost. Whoever opens such a file waits for it, so
 * that nothing old is written after something new.
 */
export class LeftWork {
  private readonly byPath = new Map<string, Promise<unknown>>()
  /** The index that was being filled: no change of the user, but its thread has the file open. */
  private readonly fills = new Map<string, Promise<unknown>>()

  leave(path: string, work: Promise<unknown>, among = this.byPath): void {
    const left = Promise.all([among.get(path), work.catch(() => undefined)]).finally(() => {
      if (among.get(path) === left) among.delete(path)
    })
    among.set(path, left)
  }

  /** What may still store a change. */
  on(path: string): Promise<unknown> | undefined {
    return this.byPath.get(path)
  }

  /** Until nothing uses the file any more, for who closes, replaces or opens it. */
  whenAlone(path: string): Promise<unknown> | undefined {
    const [work, fill] = [this.byPath.get(path), this.fills.get(path)]
    return fill === undefined ? work : Promise.all([work, fill])
  }

  /**
   * For a step that closes or replaces `session`, or needs its file for itself. The index of
   * the cohort is filled in the background, for minutes in a large one. That goes on another
   * time, so no step waits for it or is refused. Returns what lets it start again. The
   * statement that it is at ends first, which can take long although the drive is healthy.
   */
  holdIndexFill(session: StorageSession | null): () => void {
    if (session === null) return () => undefined
    const { workspace } = session
    const isFile = workspace.kind === 'sqlite'
    const { stopped, release } = holdCompoundHetFill(isFile ? workspace.path : workspace.schema)
    if (isFile && stopped !== undefined) this.leave(workspace.path, stopped, this.fills)
    return release
  }

  /**
   * After what else is left on its file. Gives up instead when the drive of the session is
   * lost, now or meanwhile.
   */
  close(
    session: StorageSession,
    drive: DriveWatch | null,
    options = { waitForReads: false }
  ): Promise<void> {
    if (drive?.state === 'lost') {
      this.giveUp(session, drive.path)
      return Promise.resolve()
    }
    let isGivenUp = false
    const isClosed = keepAsStuck()
    const { workspace } = session
    const left = workspace.kind === 'sqlite' ? this.whenAlone(workspace.path) : undefined
    const close = async (): Promise<void> => (isGivenUp ? undefined : session.close(options))
    const closed = (left === undefined ? close() : left.then(close)).finally(isClosed)
    if (drive === null) return closed
    const isLost = new Promise<void>((done) => {
      drive.onceLost(() => {
        isGivenUp = true
        this.giveUp(session, drive.path)
        done()
      })
    })
    return Promise.race([closed, isLost])
  }

  /** Of a session that another one has replaced. Never fails, and does not wait for long. */
  async closePrevious(session: StorageSession, drive: DriveWatch | null): Promise<void> {
    const closed = this.close(session, drive)
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error)
        mainLogger.warn(`Failed to close the previous session: ${reason}`, 'DatabaseManager')
      })
      .finally(() => drive?.stop())

    let timer: ReturnType<typeof setTimeout> | undefined
    const tooLong = new Promise<'tooLong'>((done) => {
      timer = setTimeout(() => done('tooLong'), CLOSE_LIMIT_MS)
    })
    if ((await Promise.race([closed, tooLong])) === 'tooLong') {
      if (session.workspace.kind === 'sqlite') this.leave(session.workspace.path, closed)
      mainLogger.warn('Closing the previous database takes long and goes on', 'DatabaseManager')
    }
    clearTimeout(timer)
  }

  private giveUp(session: StorageSession, path: string): void {
    const unfinished = session.giveUp?.(new DriveNotAnsweringError(path)) ?? null
    if (unfinished !== null) this.leave(path, unfinished)
  }
}
