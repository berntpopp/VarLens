/**
 * Settings, column layouts, remembered filters and panel sizes live in the
 * page's localStorage, which belongs to its origin. The app was served from
 * `file://` before #745, so the first start under `app://` copies them over.
 *
 * They are read from Chromium's files: without the file privileges the packaged
 * app gave up, no `file://` page may open its own localStorage any more.
 */
import { app, WebContentsView } from 'electron'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APP_ORIGIN } from '../security/app-protocol'
import { mainLogger } from '../services/MainLogger'
import { readLevelDb } from './leveldb-reader'

const FILE_ORIGIN = 'file://'
/** In the app's localStorage, written after the old entries: once it is on disk, so are they. */
const MOVED_KEY = 'varlens_file_origin_moved'

/** Chromium stores a string as a byte naming its encoding, then its characters. */
function decodeString(bytes: Buffer): string {
  return bytes.toString(bytes[0] === 0 ? 'utf16le' : 'latin1', 1)
}

export function readStoredItems(profile: string, origin: string): Record<string, string> {
  const dir = join(profile, 'Local Storage', 'leveldb')
  if (!existsSync(dir)) return {}
  return Object.fromEntries(
    [...readLevelDb(dir, Buffer.from(`_${origin}\0`, 'latin1'))].map(([key, value]) => [
      decodeString(Buffer.from(key, 'hex')),
      decodeString(value)
    ])
  )
}

async function writeAppStorage(stored: Record<string, string>): Promise<void> {
  // A view, not a window: closing the only window would quit the app.
  const { webContents } = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  try {
    // Any served file lends its origin; this one runs nothing.
    await webContents.loadURL(`${APP_ORIGIN}/favicon.svg`)
    // Never over a newer value: an earlier attempt may have been cut off.
    await webContents.executeJavaScript(`
      for (const [key, value] of ${JSON.stringify(Object.entries(stored))}) {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
      }
      localStorage.setItem('${MOVED_KEY}', '1')`)
    webContents.session.flushStorageData()
  } finally {
    webContents.close()
  }
}

/**
 * Reads the old settings, once per profile. Call it before the app is ready,
 * while Chromium does not have the files open; the function it returns stores
 * them, before the app window loads. A failure is retried on the next start.
 *
 * Chromium writes them to disk some seconds later, so only the next start, which
 * finds them there, ends the move. After that the old entries are never read
 * again: what an older version stores there later (after a downgrade) is ignored.
 */
export function takeFileOriginStorage(): () => Promise<void> {
  const profile = app.getPath('sessionData')
  const marker = join(profile, 'renderer-storage-migrated')
  if (existsSync(marker)) return async () => undefined

  const warn = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    mainLogger.warn(`Could not move the stored settings: ${message}`, 'app')
  }
  let stored: Record<string, string>
  try {
    if (MOVED_KEY in readStoredItems(profile, APP_ORIGIN)) {
      writeFileSync(marker, '')
      return async () => undefined
    }
    stored = readStoredItems(profile, FILE_ORIGIN)
  } catch (error) {
    warn(error)
    return async () => undefined
  }

  return async () => {
    try {
      const count = Object.keys(stored).length
      if (count === 0) {
        writeFileSync(marker, '')
        return
      }
      await writeAppStorage(stored)
      mainLogger.info(`Moved ${count} stored settings to ${APP_ORIGIN}`, 'app')
    } catch (error) {
      warn(error)
    }
  }
}
