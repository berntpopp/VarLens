/**
 * Keeps an IPC call in the database it was made for.
 *
 * The page shows one database, main has one open, and the ids of a case mean another
 * person in every other one. So each call that may write names the session the page
 * shows (added by the preload, taken off here), and is refused without running when
 * that is not the open one, whatever the reason that the two differ.
 *
 * Many handlers also wait (for a save dialog, a count, a download) and ask for the
 * database again afterwards: they get no other one than at the start.
 *
 * Every handler is bound here instead of each one by itself, so that new ones are
 * covered too.
 */
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { DATABASE_CONFIG } from '../../shared/config'
import {
  mayWriteToDatabase,
  needsNoDatabase,
  splitSessionTag
} from '../../shared/ipc/desktop-channel-access'
import { ErrorCode, type SerializableError } from '../../shared/types/errors'
import { mainLogger } from '../services/MainLogger'
import { toSerializableError } from './serializable-error'
import type { DatabaseManager } from '../services/DatabaseManager'

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
type Manager = Pick<
  DatabaseManager,
  | 'getDrive'
  | 'getSessionId'
  | 'isOpenSession'
  | 'runForOpenDatabase'
  | 'runSwitch'
  | 'whenReopened'
>

/** The user can stop waiting for these with `database:cancelSwitch`. */
const SWITCHING_CHANNELS = new Set([
  'database:open',
  'database:create',
  'database:postgresProfileOpen'
])

/** Calls that open another session themselves or report which one is open. */
const UNBOUND_CHANNELS = new Set([
  'database:cancelSwitch',
  'database:migrateToEncrypted',
  'database:info',
  'database:capabilities',
  'system:capabilities',
  // Downloads for all databases; loads the new data into the one that is open then.
  'hpo-data:update'
])

/** They need no database, but must not answer that there is none while it is encrypted. */
const ASK_WHAT_IS_OPEN = new Set(['database:info', 'auth:isAccountsEnabled', 'auth:currentUser'])

function refusal(channel: string, manager: Manager): SerializableError {
  const { SWITCHED, NO_DATABASE_OPEN } = DATABASE_CONFIG.MESSAGES
  const message = `${channel} was not made for the database that is open`
  mainLogger.warn(message, 'ipc')
  const userMessage = manager.getSessionId() === null ? NO_DATABASE_OPEN : SWITCHED
  return { code: ErrorCode.CONFLICT, message, userMessage }
}

export function bindIpcCallsToDatabase(ipcMain: IpcMain, getDbManager: () => Manager): IpcMain {
  const handle = (channel: string, listener: InvokeHandler): void => {
    ipcMain.handle(channel, async (event, ...sent) => {
      const { args, sessionId } = splitSessionTag(sent)
      const call = (): unknown => listener(event, ...args)
      const manager = getDbManager()
      if (SWITCHING_CHANNELS.has(channel)) {
        // The page that asked was loaded again; the new one would not learn of it.
        if (event.senderFrame === null) return refusal(channel, manager)
        return manager.runSwitch(async () => call())
      }
      // It does not run later either, so that nothing is written behind the user's back.
      const driveRefusal = needsNoDatabase(channel) ? null : manager.getDrive().refusal
      if (driveRefusal !== null) return toSerializableError(driveRefusal)
      if (!needsNoDatabase(channel) || ASK_WHAT_IS_OPEN.has(channel)) await manager.whenReopened()
      if (mayWriteToDatabase(channel) && !manager.isOpenSession(sessionId)) {
        return refusal(channel, manager)
      }
      return UNBOUND_CHANNELS.has(channel) ? call() : manager.runForOpenDatabase(call)
    })
  }
  return new Proxy(ipcMain, {
    get(target, property, receiver) {
      if (property === 'handle') return handle
      const value: unknown = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}
