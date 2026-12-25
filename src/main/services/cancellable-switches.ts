import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSwitchCancelledError } from '../database/errors'
import { DriveNotAnsweringError } from './drive/drive-files'
import { whileDriveAnswers } from './drive/drive-watch'

interface Switch {
  isCancelled: boolean
  cancel: () => void
  whenCancelled: Promise<never>
}

/**
 * Openings of a database that the user may cancel. The work itself may hang (a network
 * drive, a server that waits for a lock) and is left alone; what it opens in the end is
 * closed again instead of replacing the open database.
 */
export class CancellableSwitches {
  private readonly running = new Set<Switch>()
  private readonly scope = new AsyncLocalStorage<Switch>()

  async run<T>(open: () => Promise<T>): Promise<T> {
    let cancel: () => void = () => undefined
    const whenCancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(new DatabaseSwitchCancelledError())
    })
    whenCancelled.catch(() => undefined)
    const running: Switch = { isCancelled: false, cancel, whenCancelled }
    this.running.add(running)
    try {
      return await this.scope.run(running, open)
    } finally {
      this.running.delete(running)
    }
  }

  cancelAll(): void {
    for (const running of this.running) {
      running.isCancelled = true
      running.cancel()
    }
  }

  assertNotCancelled(): void {
    if (this.scope.getStore()?.isCancelled === true) throw new DatabaseSwitchCancelledError()
  }

  /**
   * Waits for work on a file whose drive may never answer: until the user cancels, or
   * where nobody can, until the drive is lost.
   */
  unlessGivenUp<T>(dbPath: string, work: Promise<T>): Promise<T> {
    const running = this.scope.getStore()
    if (running !== undefined) return Promise.race([work, running.whenCancelled])
    return whileDriveAnswers(dbPath, work, () => new DriveNotAnsweringError(dbPath))
  }
}
