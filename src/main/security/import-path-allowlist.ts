import { isAbsolute, resolve } from 'path'
import { DRIVE_LIMIT_MS, onDrive } from '../services/drive/drive-files'
import { PathAuthorityStore } from './path-authority-store'

/**
 * In-memory session allow-list of paths the user explicitly picked via an
 * Electron file dialog this session (or that were derived from one — files
 * discovered inside a dialog-picked folder, files extracted from a
 * dialog-picked ZIP). Cleared on app restart.
 *
 * Main-process only. Workers cannot import 'electron' and therefore cannot
 * consult this allow-list; they receive paths that main has already
 * validated. BedFilter.fromFile keeps a worker-safe defensive check as
 * defence-in-depth.
 */
const dialogAllowedPaths = new PathAuthorityStore()
const trustedImportPathEnrollmentTokens = new Set<string>()
const MAX_TRUSTED_IMPORT_PATH_ENROLLMENT_TOKENS = 16
const TRUSTED_IMPORT_PATH_ENROLLMENT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

export async function addAllowedImportPath(absolutePath: string): Promise<void> {
  if (!isAbsolute(absolutePath) || resolve(absolutePath) !== absolutePath) return
  const facts = await onDrive({ task: 'pathFacts', limitMs: DRIVE_LIMIT_MS }, absolutePath)
  dialogAllowedPaths.add(absolutePath, facts)
}

export function removeAllowedImportPath(absolutePath: string): void {
  dialogAllowedPaths.remove(absolutePath)
}

export function registerTrustedImportPathEnrollmentToken(token: string): void {
  if (!TRUSTED_IMPORT_PATH_ENROLLMENT_TOKEN_PATTERN.test(token)) return
  if (
    trustedImportPathEnrollmentTokens.size >= MAX_TRUSTED_IMPORT_PATH_ENROLLMENT_TOKENS &&
    !trustedImportPathEnrollmentTokens.has(token)
  ) {
    const oldest = trustedImportPathEnrollmentTokens.values().next().value as string | undefined
    if (oldest !== undefined) trustedImportPathEnrollmentTokens.delete(oldest)
  }
  trustedImportPathEnrollmentTokens.add(token)
}

export function isTrustedImportPathEnrollmentToken(token: string): boolean {
  return trustedImportPathEnrollmentTokens.has(token)
}

/**
 * Strict path-authority check: true only if `candidate` was explicitly
 * enrolled this session via `addAllowedImportPath` (picked through an
 * Electron file dialog, or derived from one — a file discovered inside a
 * dialog-picked folder, or a file extracted from a dialog-picked ZIP).
 * Rejects when the drive with it does not answer.
 */
export async function isStrictlyEnrolledPath(candidate: string): Promise<boolean> {
  if (!isAbsolute(candidate)) return false

  const abs = resolve(candidate)
  if (abs !== candidate) return false

  if (!dialogAllowedPaths.hasEnrollment(abs)) return false
  const facts = await onDrive({ task: 'pathFacts', limitMs: DRIVE_LIMIT_MS }, abs)
  return dialogAllowedPaths.isAuthorized(abs, facts)
}

/** Test-only reset helper. Do not call from production code. */
export function __resetAllowlistForTests(): void {
  dialogAllowedPaths.clear()
  trustedImportPathEnrollmentTokens.clear()
}

/** Forget every enrolled import path and enrollment token (desktop sign-in lock, #295). */
export function clearAllowedImportPaths(): void {
  dialogAllowedPaths.clear()
  trustedImportPathEnrollmentTokens.clear()
}
