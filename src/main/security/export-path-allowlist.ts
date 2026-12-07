import { isAbsolute, resolve } from 'node:path'
import { DRIVE_LIMIT_MS, DriveNotAnsweringError, onDrive } from '../services/drive/drive-files'
import { PathAuthorityStore } from './path-authority-store'

/** Export-only session capabilities used by `export:revealInFolder`. */
const exportRevealPaths = new PathAuthorityStore()

/** Best effort: the export is done, whatever becomes of its drive now. */
export async function addAllowedExportRevealPath(filePath: string): Promise<void> {
  if (!isAbsolute(filePath) || resolve(filePath) !== filePath) return
  try {
    const facts = await onDrive({ task: 'pathFacts', limitMs: DRIVE_LIMIT_MS }, filePath)
    exportRevealPaths.add(filePath, facts)
  } catch (error) {
    if (!(error instanceof DriveNotAnsweringError)) throw error
  }
}

export async function isAllowedExportRevealPath(filePath: string): Promise<boolean> {
  if (!isAbsolute(filePath) || resolve(filePath) !== filePath) return false
  if (!exportRevealPaths.hasEnrollment(filePath)) return false
  const facts = await onDrive({ task: 'pathFacts', limitMs: DRIVE_LIMIT_MS }, filePath)
  return exportRevealPaths.isAuthorized(filePath, facts)
}

/** Test-only reset helper. Do not call from production code. */
export function __resetExportPathAllowlistForTests(): void {
  exportRevealPaths.clear()
}

/** Forget every export path the user may reveal (desktop sign-in lock, #295). */
export function clearAllowedExportRevealPaths(): void {
  exportRevealPaths.clear()
}
