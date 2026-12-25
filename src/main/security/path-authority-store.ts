import { isAbsolute, resolve } from 'node:path'
import type { PathFacts } from './path-facts'

type PathEnrollment = Pick<PathFacts, 'realPath' | 'realParent'>

/**
 * Session-scoped capability store for paths returned by trusted dialogs.
 * Existing symlinks are pinned to the target selected at enrollment time;
 * a later retarget therefore invalidates the capability.
 *
 * It does not read the disk itself: the path may be on a network drive, so the caller
 * asks for the facts with `onDrive`.
 */
export class PathAuthorityStore {
  private readonly enrollments = new Map<string, PathEnrollment>()

  add(filePath: string, facts: PathFacts): void {
    const lexicalPath = resolve(filePath)
    const { realPath, realParent } = facts
    this.enrollments.set(lexicalPath, { realPath, realParent })
  }

  remove(filePath: string): void {
    this.enrollments.delete(resolve(filePath))
  }

  hasEnrollment(filePath: string): boolean {
    return isAbsolute(filePath) && this.enrollments.has(resolve(filePath))
  }

  isAuthorized(filePath: string, current: PathFacts): boolean {
    if (!isAbsolute(filePath)) return false
    const lexicalPath = resolve(filePath)
    if (lexicalPath !== filePath) return false

    const enrollment = this.enrollments.get(lexicalPath)
    if (enrollment === undefined) return false

    if (enrollment.realPath !== null) return current.realPath === enrollment.realPath

    // Save dialogs can enroll a path before the file exists. Once created,
    // accept a regular path at the same stable parent, never a new symlink.
    if (current.realPath !== null && current.isLink) return false
    return current.realParent === enrollment.realParent
  }

  clear(): void {
    this.enrollments.clear()
  }
}
