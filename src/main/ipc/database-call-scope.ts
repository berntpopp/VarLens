/**
 * Keeps an IPC call in the database it was made for.
 *
 * Many handlers wait (for a save dialog, a count, a download) and ask for the
 * database again afterwards. If another one was opened meanwhile, the ids of the
 * call belong to other cases there: an export of case 1 then held the comments of
 * another person. Every handler is bound here instead of each one by itself, so
 * that new ones are covered too.
 */
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import type { DatabaseManager } from '../services/DatabaseManager'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

/** Calls that open another session themselves or report which one is open. */
const UNBOUND_CHANNELS = new Set([
  'database:open',
  'database:create',
  'database:postgresProfileOpen',
  'database:migrateToEncrypted',
  'database:info',
  'database:capabilities',
  'system:capabilities',
  // Downloads for all databases; loads the new data into the one that is open then.
  'hpo-data:update'
])

export function bindIpcCallsToDatabase(
  ipcMain: IpcMain,
  getDbManager: () => Pick<DatabaseManager, 'runForOpenDatabase'>
): IpcMain {
  const handle = (channel: string, listener: InvokeHandler): void => {
    if (UNBOUND_CHANNELS.has(channel)) return ipcMain.handle(channel, listener)
    ipcMain.handle(channel, (event, ...args) =>
      getDbManager().runForOpenDatabase(() => listener(event, ...args))
    )
  }
  return new Proxy(ipcMain, {
    get(target, property, receiver) {
      if (property === 'handle') return handle
      const value: unknown = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}
