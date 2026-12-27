import { readFile, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { app } from 'electron'
import { join } from 'path'
import { onDrive } from '../../services/drive/drive-files'
import { mainLogger } from '../../services/MainLogger'

export interface ImportSettings {
  lastImportDirectory?: string
}

export const settingsPath = (): string => join(app.getPath('userData'), 'settings.json')

/** Internal deps for testing. */
export const _deps = {
  existsSync,
  readFile,
  writeFile
}

export async function loadSettings(): Promise<ImportSettings> {
  try {
    if (_deps.existsSync(settingsPath())) {
      const data = await _deps.readFile(settingsPath(), 'utf8')
      return JSON.parse(data as string)
    }
  } catch (e) {
    mainLogger.warn(
      'Failed to load settings (file may not exist or parse error): ' +
        (e instanceof Error ? e.message : String(e)),
      'settings-io'
    )
  }
  return {}
}

/** How long a file dialog waits for the drive with the folder it was last used in. */
const LAST_FOLDER_LIMIT_MS = 2_000

/**
 * Where a file dialog for an import opens: the last folder, unless its drive does not
 * answer. Electron looks for that folder in the main thread, which would freeze the app.
 */
export async function importDialogFolder(settings: ImportSettings): Promise<string | undefined> {
  const folder = settings.lastImportDirectory
  if (folder === undefined) return undefined
  try {
    await onDrive({ task: 'touch', limitMs: LAST_FOLDER_LIMIT_MS }, join(folder, 'any'))
    return folder
  } catch {
    return undefined
  }
}

export async function saveSettings(settings: ImportSettings): Promise<void> {
  try {
    await _deps.writeFile(settingsPath(), JSON.stringify(settings, null, 2))
  } catch (error) {
    mainLogger.error(`Failed to save settings: ${error}`, 'import')
  }
}
