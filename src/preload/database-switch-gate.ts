import type { IpcRenderer } from 'electron'
import { DATABASE_CONFIG } from '../shared/config/database.config'
import {
  isPreAuthChannel,
  mayWriteToDatabase,
  type SessionTag
} from '../shared/ipc/desktop-channel-access'

/**
 * Calls that no field waits for when it saves: runs, lookups and table reads,
 * which may take minutes. Any other one may be part of a save, also a read, since
 * most fields read what is stored before they write.
 */
const NOT_PART_OF_A_SAVE =
  /^(batch-import|cohort|database|export|gene-ref|gnomad|hpo|hpo-data|import|jobs|myvariant|protein|reference-services|shell|spliceai|variants|vep):|^cases:(delete|list|query|startDelete)|^panels:(search|import|generate|autocomplete|validate)/

/**
 * Answered also after another database was opened: cancels, work for all databases of
 * this computer, and what cleans up. A ZIP is extracted to files with patient data;
 * whoever asked for it deletes them when it is no longer wanted.
 */
const FOR_ANY_DATABASE = new Set([
  'batch-import:cancel',
  'batch-import:cleanupZipTemp',
  'batch-import:extractZip',
  'cohort:geneBurdenCancel',
  'export:cancel',
  'export:revealInFolder',
  'gene-ref:update',
  'hpo-data:update',
  'import:cancel',
  'jobs:cancel',
  'reference-services:setPolicy',
  'reference-services:status',
  'shell:openExternal',
  'vep:cancel'
])

/** Also everything that opens or names a database, signs in, or is asked of the app itself. */
const isForAnyDatabase = (channel: string): boolean =>
  FOR_ANY_DATABASE.has(channel) ||
  isPreAuthChannel(channel) ||
  (channel.startsWith('database:') && channel !== 'database:overview')

/** How long a switch waits for saves on their way before the user is asked. */
const LIMIT_MS = 5000
/**
 * So long for reads, which are rather those of a view: the page knows which saves have not
 * come to their write yet (renderer/src/stores/saves-under-way.ts).
 */
const READS_LIMIT_MS = 2000
const POLL_MS = 20

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface DatabaseSwitchGate {
  /** From now on every call goes through the gate. */
  install: (ipc: Pick<IpcRenderer, 'invoke'>) => void
  /** Resolves true once all writes on their way are answered, false when that takes too long. */
  finishWrites: () => Promise<boolean>
  /**
   * The page shows this session only; what it writes from here on is meant for it, and
   * the views before get no answer any more. `isSameData`: they are still shown.
   */
  viewsReplaced: (sessionId: string, isSameData?: boolean) => void
}

/**
 * Names the database a change is meant for.
 *
 * A change carries ids that belong to other cases in every other database, and main
 * and the page can differ in which one is open: during a switch, or after one that
 * went wrong. So every call that may write carries the session that the page has said
 * it shows. Main refuses it when another one is open (src/main/ipc/database-call-scope.ts).
 *
 * Something begun for one database may wait for an answer and then write, when the page
 * already shows the next one. So an answer that comes after the views that asked for it
 * are gone is an error instead: what follows it does not run.
 */
export function createDatabaseSwitchGate(): DatabaseSwitchGate {
  let shownSession: string | null = null
  /** Counts the databases shown, to tell which one a call was made for. */
  let shown = 0
  let writes = 0
  let reads = 0

  async function finishWrites(): Promise<boolean> {
    const start = Date.now()
    const isQuiet = (): boolean =>
      writes === 0 && (reads === 0 || Date.now() > start + READS_LIMIT_MS)
    // Twice in a row: between its read and its write a save is not on its way.
    for (let quiet = 0; quiet < 2; quiet = isQuiet() ? quiet + 1 : 0) {
      if (Date.now() > start + LIMIT_MS) return false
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
      const isSave = !isPreAuthChannel(channel) && !NOT_PART_OF_A_SAVE.test(channel)
      const isWrite = isSave && mayWriteToDatabase(channel)
      const count = (one: 1 | -1): void => {
        if (isWrite) writes += one
        else if (isSave) reads += one
      }
      const shownAtCall = shown
      count(1)
      const answer = (async () => sendNow(channel, ...sent))()
      await Promise.allSettled([answer])
      count(-1)
      if (shown !== shownAtCall && !isForAnyDatabase(channel)) {
        throw new Error(DATABASE_CONFIG.MESSAGES.OTHER_SHOWN)
      }
      return answer
    }
  }

  return {
    install,
    finishWrites,
    viewsReplaced: (sessionId, isSameData = false) => {
      shownSession = sessionId
      if (!isSameData) shown++
    }
  }
}

/** The gate of this page. */
export const databaseSwitchGate = createDatabaseSwitchGate()
