/** Display helpers for the file references of an import (paths or upload names). */

/** Last segment of a Windows or POSIX path. */
export function fileName(filePath: string): string {
  return filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1)
}

/** Tooltip text: the full path when there is one (desktop), else the bare name. */
export function fileTitle(filePath: string): string {
  return /^(?:\/|\\|[A-Za-z]:[\\/])/.test(filePath) ? filePath : fileName(filePath)
}
