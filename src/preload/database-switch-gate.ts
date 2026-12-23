import type { IpcRenderer } from 'electron'
import {
  isPreAuthChannel,
  mayWriteToDatabase,
  type SessionTag
} from '../shared/ipc/desktop-channel-access'

/**
 * Calls that no field waits for when it saves: runs, lookups and table reads,
 * which may take minutes. Any other call counts as part of a save, also a read,
 * since most fields read what is stored before they write.
 */
const NOT_PART_OF_A_SAVE =
  /^(batch-import|cohort|database|export|gene-ref|gnomad|hpo|hpo-data|import|jobs|myvariant|protein|reference-services|shell|spliceai|variants|vep):|^cases:(delete|list|query|startDelete)|^panels:(search|import|generate|autocomplete|validate)/

/** How long a switch waits for saves on their way before the user is asked. */
const LIMIT_MS = 5000
const POLL_MS = 20

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface DatabaseSwitchGate {
  /** From now on every call goes through the gate. */
  install: (ipc: Pick<IpcRenderer, 'invoke'>) => void
  /** Resolves true once all saves on their way are answered, false when that takes too long. */
  finishWrites: () => Promise<boolean>
  /** The page shows this session only; what it writes from here on is meant for it. */
  viewsReplaced: (sessionId: string) => void
}

/**
 * Names the database a change is meant for.
 *
 * A change carries ids that belong to other cases in every other database, and main
 * and the page can differ in which one is open: during a switch, or after one that
 * went wrong. So every call that may write carries the session that the page has said
 * it shows. Main refuses it when another one is open (src/main/ipc/database-call-scope.ts).
 */
export function createDatabaseSwitchGate(): DatabaseSwitchGate {
  let shownSession: string | null = null
  let saves = 0

  async function finishWrites(): Promise<boolean> {
    const end = Date.now() + LIMIT_MS
    // Twice in a row: between its read and its write a save is not on its way.
    for (let quiet = 0; quiet < 2; quiet = saves === 0 ? quiet + 1 : 0) {
      if (Date.now() > end) return false
      await delay(POLL_MS)
    }
    return true
  }

  function install(ipc: Pick<IpcRenderer, 'invoke'>): void {
    const sendNow = ipc.invoke.bind(ipc)

    ipc.invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
      const tag: SessionTag[] =
        shownSession === null ? [] : [{ varlensDatabaseSession: shownSession }]
      const sent = mayWriteToDatabase(channel) ? [...args, ...tag] : args
      if (isPreAuthChannel(channel) || NOT_PART_OF_A_SAVE.test(channel)) {
        return sendNow(channel, ...sent)
      }
      saves++
      try {
        return await sendNow(channel, ...sent)
      } finally {
        saves--
      }
    }
  }

  return {
    install,
    finishWrites,
    viewsReplaced: (sessionId) => {
      shownSession = sessionId
    }
  }
}

/** The gate of this page. */
export const databaseSwitchGate = createDatabaseSwitchGate()
