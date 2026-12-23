import type { IpcRenderer } from 'electron'
import { DATABASE_CONFIG } from '../shared/config/database.config'
import { isPreAuthChannel, VIEWER_CHANNELS } from '../shared/ipc/desktop-channel-access'

/** Calls after which another database is open. */
const SWITCHING_CHANNELS = new Set([
  'database:open',
  'database:create',
  'database:postgresProfileOpen'
])

/** Closes the database for a while, but afterwards the same data is open again. */
const REOPENING_CHANNEL = 'database:migrateToEncrypted'

/** Stops or cleans up work; the switch may be waiting for just that. */
const CANCELLING_CHANNELS = new Set([
  'batch-import:cancel',
  'batch-import:cleanupZipTemp',
  'cohort:geneBurdenCancel',
  'export:cancel',
  'import:cancel',
  'jobs:cancel',
  'vep:cancel'
])

/**
 * Calls that no field waits for when it saves: runs, lookups and table reads,
 * which may take minutes. Any other call counts as part of a save, also a read,
 * since most fields read what is stored before they write.
 */
const NOT_PART_OF_A_SAVE =
  /^(batch-import|cohort|database|export|gene-ref|gnomad|hpo|hpo-data|import|jobs|myvariant|protein|reference-services|shell|spliceai|variants|vep):|^cases:(delete|list|query|startDelete)|^panels:(search|import|generate|autocomplete|validate)/

export const SWITCHED_MESSAGE = DATABASE_CONFIG.MESSAGES.SWITCHED

/** How long a switch waits for saves on their way, and a refusal for the page's signal. */
const LIMIT_MS = 5000
const POLL_MS = 20

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface DatabaseSwitchGate {
  /** From now on every call goes through the gate. */
  install: (ipc: Pick<IpcRenderer, 'invoke'>) => void
  /**
   * The page is about to switch: resolves true once all saves on their way are
   * answered, false when that takes too long. After the switch succeeded, writes
   * are then refused until `viewsReplaced`.
   */
  finishWrites: () => Promise<boolean>
  /** The page shows the new database only; what is sent from here on is meant for it. */
  viewsReplaced: () => void
}

/**
 * Keeps a change made on the screen of one database out of the next.
 *
 * Main opens the new database a moment before the page hears of it, and the page
 * replaces its views a moment later still. A change in between carries ids of the
 * old database, which belong to other cases in the new one. So while a switch
 * runs, everything that is not known to only read waits here: it is refused if the
 * switch succeeds and sent if it does not.
 */
export function createDatabaseSwitchGate(): DatabaseSwitchGate {
  let switches = 0
  let held: Array<{ forward: () => void; refuse: () => void }> = []
  let saves = 0
  let pageWillSignal = false
  let awaitsSignal: ReturnType<typeof setTimeout> | null = null

  function settle(action: 'forward' | 'refuse'): void {
    const calls = held
    held = []
    for (const call of calls) call[action]()
  }

  function viewsReplaced(): void {
    if (awaitsSignal !== null) clearTimeout(awaitsSignal)
    awaitsSignal = null
  }

  async function finishWrites(): Promise<boolean> {
    pageWillSignal = true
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

    async function send(channel: string, args: unknown[]): Promise<unknown> {
      if (isPreAuthChannel(channel) || NOT_PART_OF_A_SAVE.test(channel)) {
        return sendNow(channel, ...args)
      }
      saves++
      try {
        return await sendNow(channel, ...args)
      } finally {
        saves--
      }
    }

    async function runSwitch(channel: string, args: unknown[]): Promise<unknown> {
      switches++
      let switched = false
      try {
        const result: unknown = await sendNow(channel, ...args)
        switched =
          channel !== REOPENING_CHANNEL &&
          (result as { success?: unknown } | null | undefined)?.success === true
        return result
      } finally {
        switches--
        if (switched) {
          viewsReplaced()
          // The limit: writes must not be refused for ever because a signal is missing.
          if (pageWillSignal) awaitsSignal = setTimeout(viewsReplaced, LIMIT_MS)
          settle('refuse')
        } else if (switches === 0) settle('forward')
        pageWillSignal = false
      }
    }

    ipc.invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
      if (SWITCHING_CHANNELS.has(channel) || channel === REOPENING_CHANNEL) {
        return runSwitch(channel, args)
      }
      const passes =
        isPreAuthChannel(channel) ||
        VIEWER_CHANNELS.has(channel) ||
        CANCELLING_CHANNELS.has(channel)
      if (passes || (switches === 0 && awaitsSignal === null)) return send(channel, args)
      if (switches === 0) return Promise.reject(new Error(SWITCHED_MESSAGE))
      return new Promise((resolve, reject) => {
        held.push({
          forward: () => void send(channel, args).then(resolve, reject),
          refuse: () => reject(new Error(SWITCHED_MESSAGE))
        })
      })
    }
  }

  return { install, finishWrites, viewsReplaced }
}

/** The gate of this page. */
export const databaseSwitchGate = createDatabaseSwitchGate()
