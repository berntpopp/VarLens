import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** What the file system says about a path, for the decision whether it may be used. */
export interface PathFacts {
  /** Without links; null when nothing is there. */
  realPath: string | null
  realParent: string | null
  isLink: boolean
  /** Also when one of its folders is a link. */
  isThroughLink: boolean
}

/** Reads the disk: for a path that may be on a network drive only outside the main thread. */
export function readPathFacts(path: string): PathFacts {
  return {
    realPath: tryRealpath(path),
    realParent: tryRealpath(dirname(path)),
    isLink: isSymbolicLink(path),
    isThroughLink: isThroughLink(path)
  }
}

export function tryRealpath(path: string): string | null {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
}

/** Without links as far as it exists: one may create a file in a linked folder. */
export function realPathOf(path: string): string {
  const parent = dirname(path)
  return tryRealpath(path) ?? join(tryRealpath(parent) ?? parent, basename(path))
}

/** macOS and Windows file systems are case-insensitive by default. */
export const comparablePath = (path: string): string =>
  process.platform === 'linux' ? path : path.toLowerCase()

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false // Missing paths may still have a link above them.
  }
}

function isThroughLink(path: string): boolean {
  for (let cursor = path; ; cursor = dirname(cursor)) {
    if (isSymbolicLink(cursor)) return true
    if (dirname(cursor) === cursor) return false
  }
}
