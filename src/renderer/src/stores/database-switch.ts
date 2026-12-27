/**
 * What happens on the page around the opening of another database. Its ids belong
 * to other cases there, so what was typed for the old one is saved first, and
 * nothing more can be typed or clicked until the new one is shown. The user is
 * told what is waited for and can always stay (DatabaseSwitchDialog.vue).
 */
import { nextTick, ref, shallowRef } from 'vue'
import type { DatabaseOpenResult, WindowAPI } from '../../../shared/types/api'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import { formatError } from '../utils/ipc-result'
import { useCapabilityStore } from './capabilityStore'
import { forgetSaves, isSaving } from './saves-under-way'

export const NOT_OPENED = 'No other database was opened.'
export const UNCONFIRMED = 'The last change: it was sent, but nothing confirms that it was saved.'

/** How often to look at quit whether everything is saved. */
const RETRY_MS = 200
const POLL_MS = 20
/** How long saves on their way may take before the user is asked. */
const SAVE_LIMIT_MS = 5000

/** The menu with the databases (DatabasePicker.vue), which a notice elsewhere can open too. */
export const isDatabaseMenuOpen = ref(false)

export type SwitchStep =
  /** Something is waited for; `stay` ends that. */
  | { kind: 'saving' | 'opening'; database: string; stay: () => void }
  /** These would be lost. */
  | { kind: 'losing'; database: string; unsaved: string[]; stay: () => void; goOn: () => void }

/** Where the switch is that runs now, for the dialog. */
export const switchStep = shallowRef<SwitchStep | null>(null)

/** Fields that save when they are left, each with what it holds that is not saved (or null). */
export const unsavedEdits = new Set<() => string | null>()

/** False when that takes too long; more may have been typed since. */
async function finishSaves(api: WindowAPI): Promise<boolean> {
  const end = Date.now() + SAVE_LIMIT_MS
  // A save that was only reading by then has its write still before it.
  while (unwrapIpcResult(await api.database.finishWrites())) {
    if (!isSaving()) return true
    if (Date.now() > end) return false
    await new Promise((done) => setTimeout(done, POLL_MS))
  }
  return false
}

const listUnsaved = (): string[] =>
  [...unsavedEdits].map((describe) => describe()).filter((what) => what !== null)

type LeaveQuestion = () => Promise<boolean> | null
let askToLeave: LeaveQuestion = () => null

/** The shell's question about unsaved work; null when there is none, true: go on. */
export function setDatabaseSwitchQuestion(question: LeaveQuestion): void {
  askToLeave = question
}

/** Asks about unsaved work; false when the user stays. Before a dialog covers the question. */
export async function confirmDatabaseSwitch(): Promise<boolean> {
  return (await askToLeave()) !== false
}

/** The body also holds the dialog layer. Returns how to unlock it. */
function lockPage(focused: Element | null): () => void {
  document.body.inert = true
  return () => {
    document.body.inert = false
    const isLost = document.activeElement === null || document.activeElement === document.body
    if (isLost && focused instanceof HTMLElement && focused.isConnected) focused.focus()
  }
}

/** True once everything typed is saved, or the user gives up what is not. */
async function saveOrGiveUp(api: WindowAPI, database: string): Promise<boolean> {
  const isAnswered = await new Promise<boolean | null>((resolve, reject) => {
    switchStep.value = { kind: 'saving', database, stay: () => resolve(null) }
    finishSaves(api).then(resolve, reject)
  })
  if (isAnswered === null) return false
  const unsaved = listUnsaved()
  if (!isAnswered && unsaved.length === 0) unsaved.push(UNCONFIRMED)
  if (unsaved.length === 0) return true
  return new Promise<boolean>((resolve) => {
    const [stay, goOn] = [() => resolve(false), () => resolve(true)]
    switchStep.value = { kind: 'losing', database, unsaved, stay, goOn }
  })
}

/**
 * Before the app ends. Resolves once nothing that was typed is unsaved, so never when a
 * save was refused and nobody tries again: main asks the user meanwhile.
 */
export async function saveBeforeQuit(api: WindowAPI): Promise<void> {
  useCapabilityStore().requireCapability('localDatabaseFiles')
  // Fields save when they are left.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  while (!(await finishSaves(api)) || listUnsaved().length > 0) {
    await new Promise((done) => setTimeout(done, RETRY_MS))
  }
}

/** Null when the user does not want to wait for it any longer. */
function openOrStay(
  open: () => Promise<DatabaseOpenResult>,
  database: string
): Promise<DatabaseOpenResult | null> {
  return new Promise((resolve, reject) => {
    switchStep.value = { kind: 'opening', database, stay: () => resolve(null) }
    open().then(resolve, reject)
  })
}

export interface DatabaseSwitch {
  /** What the user knows it by. */
  database: string
  open: () => Promise<DatabaseOpenResult>
  /** Shows the database that was opened, and resolves when nothing of the old one is left. */
  show: (result: DatabaseOpenResult) => Promise<void>
  /** Shows what main has open if that is another one than the page shows; true if it was. */
  showOpenDatabase: () => Promise<boolean>
}

/**
 * Opens another database, or stays: when the user does not want to lose something or
 * to wait, or when it fails. In the end the page always shows the one main has open.
 */
export async function switchDatabase(
  api: WindowAPI,
  { database, open, show, showOpenDatabase }: DatabaseSwitch
): Promise<DatabaseOpenResult> {
  useCapabilityStore().requireCapability('localDatabaseFiles')
  const focused = document.activeElement
  // Fields save when they are left; this also ends the edit for the question below.
  if (focused instanceof HTMLElement) focused.blur()
  if (!(await confirmDatabaseSwitch())) return { success: false }

  const unlock = lockPage(focused)
  let isShown = false
  try {
    if (!(await saveOrGiveUp(api, database))) return { success: false, error: NOT_OPENED }
    const result = await openOrStay(open, database)
    if (result === null) {
      // Main opens nothing after this; if it had just done so, that one is shown.
      unwrapIpcResult(await api.database.cancelSwitch())
      isShown = true
      return (await showOpenDatabase()) ? { success: true } : { success: false, error: NOT_OPENED }
    }
    if (result.success) {
      await show(result)
      isShown = true
    }
    return result
  } finally {
    if (!isShown) {
      await showOpenDatabase().catch((error: unknown) => {
        logService.warn(`Could not ask which database is open: ${formatError(error)}`, 'database')
      })
    }
    switchStep.value = null
    await nextTick() // the dialog had the focus
    unlock()
  }
}

/**
 * To be called when the views of the old database are gone and those of the new one are
 * not there yet; it has its effect at once. `sessionId` is missing on the web only.
 */
export async function reportShownDatabase(
  api: WindowAPI,
  sessionId: string | undefined,
  isSameData: boolean
): Promise<void> {
  if (!isSameData) forgetSaves()
  if (sessionId === undefined) return
  useCapabilityStore().requireCapability('localDatabaseFiles')
  unwrapIpcResult(await api.database.viewsReplaced(sessionId, isSameData))
}
