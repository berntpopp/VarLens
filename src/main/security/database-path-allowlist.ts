import { isAbsolute, resolve } from 'node:path'
import type { DatabaseManager } from '../services/DatabaseManager'
import { InvalidParametersError } from '../ipc/errors'
import { DATABASE_CONFIG } from '../../shared/config'
import { DRIVE_LIMIT_MS, onDrive } from '../services/drive/drive-files'
import { comparablePath } from './path-facts'
import { PathAuthorityStore } from './path-authority-store'

const dialogAllowedDatabasePaths = new PathAuthorityStore()

export async function addAllowedDatabasePath(absolutePath: string): Promise<void> {
  if (!isAbsolute(absolutePath) || resolve(absolutePath) !== absolutePath) return
  const facts = await onDrive({ task: 'pathFacts', limitMs: DRIVE_LIMIT_MS }, absolutePath)
  dialogAllowedDatabasePaths.add(absolutePath, facts)
}

/** `limitMs`: rejects when the drive takes longer; left out where the user can cancel. */
export async function isAllowedDatabasePath(
  candidate: string,
  getDbManager: () => DatabaseManager,
  limitMs?: number
): Promise<boolean> {
  if (!isAbsolute(candidate) || resolve(candidate) !== candidate) return false
  const facts = await onDrive({ task: 'pathFacts', limitMs }, candidate)

  // A dialog enrollment is a pinned capability. If its target changed,
  // fail closed instead of resurrecting the stale path merely because the
  // same lexical string is still present in current/recent metadata.
  if (dialogAllowedDatabasePaths.hasEnrollment(candidate)) {
    return dialogAllowedDatabasePaths.isAuthorized(candidate, facts)
  }

  // Persisted current/recent metadata records only a lexical path; it does
  // not retain the real target needed to pin a symlink. Require the user to
  // select such paths again so the session store can capture that target.
  if (facts.isThroughLink) return false
  return isKnownDatabasePath(candidate, getDbManager)
}

/** Whether it is the open or a recent database, by its path alone. */
export function isKnownDatabasePath(
  candidate: string,
  getDbManager: () => DatabaseManager
): boolean {
  if (!isAbsolute(candidate) || resolve(candidate) !== candidate) return false
  const manager = getDbManager()
  if (manager.getCurrentPath() === candidate) return true
  return manager.getRecentDatabases().some((db) => db.path === candidate)
}

/** How long an export waits for the drives of other databases than its own. */
const OTHER_DRIVES_LIMIT_MS = 2_000

/** Refuse a write target that is the open or a recent database (or its sidecar files). */
export async function assertNotDatabaseFile(
  target: string,
  getDbManager: () => DatabaseManager
): Promise<void> {
  const manager = getDbManager()
  const paths = [manager.getCurrentPath(), ...manager.getRecentDatabases().map((d) => d.path)]
  const known = new Set(paths.filter((path): path is string => path !== null && path !== ''))
  // A target on a drive that does not answer is refused here, so the drives of the
  // databases need not answer: a path that leads to one would lead to that drive.
  const [realTarget, ...databases] = await Promise.all([
    onDrive({ task: 'realPaths', limitMs: DRIVE_LIMIT_MS }, target),
    ...[...known].map(realDatabaseFiles)
  ])
  if (databases.flat().map(comparablePath).includes(comparablePath(realTarget[0]))) {
    throw new InvalidParametersError(
      'Export target is a database file',
      DATABASE_CONFIG.MESSAGES.EXPORT_TARGET_IS_DATABASE
    )
  }
}

async function realDatabaseFiles(path: string): Promise<string[]> {
  const files = DATABASE_CONFIG.SIDECAR_SUFFIXES.map((suffix) => path + suffix)
  try {
    return await onDrive({ task: 'realPaths', limitMs: OTHER_DRIVES_LIMIT_MS }, path, files)
  } catch {
    return [path, ...files].map((file) => resolve(file))
  }
}

/** Test-only reset helper. Do not call from production code. */
export function __resetDatabasePathAllowlistForTests(): void {
  dialogAllowedDatabasePaths.clear()
}

/** Forget every enrolled database path (desktop sign-in lock, #295). */
export function clearAllowedDatabasePaths(): void {
  dialogAllowedDatabasePaths.clear()
}
