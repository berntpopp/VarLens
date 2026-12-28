import { basename, resolve } from 'node:path'
import { DATABASE_CONFIG } from '../../../shared/config'
import { migrateSqliteOffThread } from '../../database/migrate-off-thread'
import { ConflictError } from '../../ipc/errors'
import { comparablePath } from '../../security/path-facts'
import { createSqliteStorageSession } from '../../storage/sqlite/createSqliteStorageSession'
import type { StorageSession } from '../../storage/session'
import type { CancellableSwitches } from '../cancellable-switches'
import type { ExistingDatabaseBinding } from '../database-session-lock'
import { fileDeletions } from '../jobs/running-work'
import { mainLogger } from '../MainLogger'
import { changeOn, DRIVE_LIMIT_MS, DriveNotAnsweringError, onDrive } from './drive-files'
import type { LeftWork } from './left-work'

/**
 * - `use`: it is opened, open, or closed for a moment to be encrypted
 * - `delete`: the user deletes it
 * - `undo`: a cancelled creation is taken back
 */
type Purpose = 'use' | 'delete' | 'undo'

interface Reservation {
  readonly name: string
  readonly purpose: Purpose
  /** The database and its companions, by the path that was given and by the real one. */
  files: string[]
}

/** One creation of a database: what became of its file, once the worker has begun. */
export interface Creation {
  opening?: ReturnType<typeof migrateSqliteOffThread>
  /** As in its reservation. */
  files?: string[]
}

const withCompanions = (path: string): string[] =>
  ['', ...DATABASE_CONFIG.SIDECAR_SUFFIXES].map((suffix) => comparablePath(path + suffix))

/**
 * Who uses which database file. Opening and deleting take time and wait for one thing or
 * another, so each reserves the file before its first wait: a file that is deleted is not
 * opened or created meanwhile, and one that is open, or about to be, is not deleted.
 */
export class DatabaseFiles {
  private readonly reservations = new Set<Reservation>()
  private readonly bySession = new WeakMap<StorageSession, Reservation>()

  constructor(
    private readonly switches: CancellableSwitches,
    private readonly leftWork: LeftWork
  ) {}

  /** Opens and migrates the file in a worker. Only for a `creation` one that is not there. */
  async open(
    path: string,
    key?: string,
    creation?: Creation,
    beforeMigrate?: (binding: ExistingDatabaseBinding) => void
  ): Promise<StorageSession> {
    let opening: Creation['opening']
    const own = await this.use(path)
    try {
      await this.whenLeftAlone(path)
      // One that is taken back under another path was not waited for.
      this.assertFree(own, ['delete', 'undo'])
      if (
        creation === undefined &&
        beforeMigrate !== undefined &&
        path !== ':memory:' &&
        path !== ''
      ) {
        const binding = await this.switches.unlessGivenUp(
          path,
          onDrive({ task: 'readPlatformBinding' }, path, key)
        )
        beforeMigrate(binding)
      }
      opening = migrateSqliteOffThread(path, key, creation !== undefined)
      if (creation !== undefined) Object.assign(creation, { opening, files: own.files })
      const migration = await this.switches.unlessGivenUp(path, opening)
      if (migration.error !== undefined) throw migration.error
      const session = createSqliteStorageSession(path, key, {}, migration.ran)
      this.bySession.set(session, own)
      return session
    } catch (error) {
      // A worker that nobody waits for any more has the file open all the same.
      void Promise.resolve(opening).finally(() => this.release(own))
      throw error
    }
  }

  /** `session` is closed, or `leftWork` waits for that. */
  closed(session: StorageSession): void {
    const own = this.bySession.get(session)
    if (own !== undefined) this.release(own)
  }

  /** For a step that closes `session` and opens its file again. Returns what ends that. */
  keepReserved(session: StorageSession | null): () => void {
    const open = session === null ? undefined : this.bySession.get(session)
    if (open === undefined) return () => undefined
    const own = { ...open }
    this.reservations.add(own)
    return () => this.release(own)
  }

  /** Runs `work`, which opens or creates the file and stores its key before that. */
  async whileUsed<T>(path: string, work: () => Promise<T>): Promise<T> {
    const own = await this.use(path)
    try {
      return await work()
    } finally {
      this.release(own)
    }
  }

  /** Runs `remove` once nothing works on the file any more. It must begin with the removal. */
  async whileDeleted<T>(path: string, remove: () => Promise<T>): Promise<T> {
    const own = this.reserve(path, 'delete')
    fileDeletions.add(own)
    const release = (): void => {
      fileDeletions.delete(own)
      this.release(own)
    }
    let mayGoOn = true
    try {
      await this.followLinks(own, path, DRIVE_LIMIT_MS)
      // On Windows a file that is open cannot be deleted.
      await this.whenLeftAlone(path)
      this.assertFree(own)
      return await remove()
    } catch (error) {
      mayGoOn = !(error instanceof DriveNotAnsweringError) || error.hasBegun
      throw error
    } finally {
      const change = mayGoOn ? changeOn(path) : undefined
      if (change === undefined) release()
      else void change.finally(release)
    }
  }

  /**
   * After a creation that was cancelled: its key goes too, so nobody could open the file. The
   * next one at this path waits for the removal, and one by another path is refused (`open`).
   */
  takeBack(path: string, { opening, files }: Creation): void {
    if (opening === undefined || files === undefined) return
    const own: Reservation = { name: basename(path), purpose: 'undo', files }
    this.reservations.add(own)
    const removal = opening
      .then(async ({ created }) => {
        if (created === true) await onDrive({ task: 'removeNewDatabase' }, path)
      })
      .catch((error: unknown) =>
        mainLogger.warn(`Could not remove a cancelled database: ${String(error)}`, 'DatabaseFiles')
      )
      .finally(() => this.release(own))
    this.leftWork.leave(path, removal)
  }

  private async use(path: string): Promise<Reservation> {
    const own = this.reserve(path, 'use')
    try {
      await this.switches.unlessGivenUp(path, this.followLinks(own, path))
      return own
    } catch (error) {
      this.release(own)
      throw error
    }
  }

  private reserve(path: string, purpose: Purpose): Reservation {
    const own = { name: basename(path), purpose, files: withCompanions(resolve(path)) }
    this.assertFree(own)
    this.reservations.add(own)
    return own
  }

  private release(own: Reservation): void {
    this.reservations.delete(own)
  }

  /** The same file may be reserved under another path. */
  private async followLinks(own: Reservation, path: string, limitMs?: number): Promise<void> {
    const [realPath] = await onDrive({ task: 'realPaths', limitMs }, path)
    const files = [...new Set([...own.files, ...withCompanions(realPath)])]
    this.assertFree(own, undefined, files)
    own.files = files
  }

  private assertFree(
    own: Reservation,
    against: Purpose[] = own.purpose === 'use' ? ['delete'] : ['use', 'delete', 'undo'],
    files = own.files
  ): void {
    for (const other of this.reservations) {
      if (other === own || !against.includes(other.purpose)) continue
      if (!other.files.some((file) => files.includes(file))) continue
      throw other.purpose === 'use'
        ? new ConflictError(
            'The database file is in use',
            `"${own.name}" is open or being opened, so it cannot be deleted. Open another ` +
              'database first.'
          )
        : new ConflictError(
            'The database file is being deleted',
            `"${own.name}" is being deleted. Wait until that is done.`
          )
    }
  }

  /** Until nothing works on that file any more. */
  private async whenLeftAlone(path: string): Promise<void> {
    // Something else may be left there meanwhile.
    let work = this.leftWork.whenAlone(path)
    while (work !== undefined) {
      await this.switches.unlessGivenUp(path, work)
      work = this.leftWork.whenAlone(path)
    }
  }
}
