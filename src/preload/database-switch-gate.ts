import type { IpcRenderer } from 'electron'
import { isPreAuthChannel, VIEWER_CHANNELS } from '../shared/ipc/desktop-channel-access'

/** Calls after which another database is open. */
const SWITCHING_CHANNELS = new Set([
  'database:open',
  'database:create',
  'database:postgresProfileOpen'
])

export const SWITCHED_MESSAGE =
  'Another database was opened before this could be done. Nothing was changed.'

/**
 * Keeps a change made on the screen of one database out of the next.
 *
 * Main opens the new database a moment before the page hears of it. A click in
 * between carries ids of the old database, which belong to other cases in the new
 * one. So while a switch runs, everything that is not known to only read waits
 * here: it is refused if the switch succeeds and sent if it does not.
 */
export function holdWritesDuringDatabaseSwitch(ipc: Pick<IpcRenderer, 'invoke'>): void {
  const send = ipc.invoke.bind(ipc)
  let switches = 0
  let held: Array<{ forward: () => void; refuse: () => void }> = []

  function settle(action: 'forward' | 'refuse'): void {
    const calls = held
    held = []
    for (const call of calls) call[action]()
  }

  async function switchDatabase(channel: string, args: unknown[]): Promise<unknown> {
    switches++
    let switched = false
    try {
      const result: unknown = await send(channel, ...args)
      switched = (result as { success?: unknown } | null | undefined)?.success === true
      return result
    } finally {
      switches--
      if (switched) settle('refuse')
      else if (switches === 0) settle('forward')
    }
  }

  ipc.invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
    if (SWITCHING_CHANNELS.has(channel)) return switchDatabase(channel, args)
    if (switches === 0 || isPreAuthChannel(channel) || VIEWER_CHANNELS.has(channel)) {
      return send(channel, ...args)
    }
    return new Promise((resolve, reject) => {
      held.push({
        forward: () => void send(channel, ...args).then(resolve, reject),
        refuse: () => reject(new Error(SWITCHED_MESSAGE))
      })
    })
  }
}
