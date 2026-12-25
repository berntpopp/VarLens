/**
 * What `file-worker.ts` does with files that the user picked for an import or an export.
 * The import modules are loaded when they are needed: most threads never read such a file.
 */
import {
  closeSync,
  copyFileSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type { DuplicateCheckItem } from '../../../shared/types/batch-import'
import type { JsonFieldPreviewResult, VcfMultiPreviewResult } from '../../../shared/types/import'
import { isImportableVariantFileName } from '../../../shared/utils/importable-file'
import { DecompressedSizeExceededError } from '../../import/stream-utils'
import type { VcfPreviewResult } from '../../import/vcf/types'
import { beginChange } from './change-gate'

/** Tells a file that was reserved from one that somebody put in its place. */
type FileIdentity = { dev: number; ino: number }

export const USER_FILE_TASKS = {
  /** Those of `paths` that are files, not folders or links. */
  regularFiles: (paths: string[]): string[] => paths.filter(isRegularFile),

  /** The files directly in `folder` that an import takes. */
  importableFiles: (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isImportableVariantFileName(entry.name))
      .map((entry) => join(folder, entry.name)),

  async vcfPreview(path: string): Promise<VcfPreviewResult> {
    return (await import('../../import/vcf/vcf-preview')).getVcfPreview(path)
  },

  async vcfMultiPreview(paths: string[]): Promise<VcfMultiPreviewResult> {
    return (await import('../../import/vcf/vcf-preview')).getVcfMultiPreview(paths)
  },

  async jsonPreview(path: string): Promise<JsonFieldPreviewResult> {
    return (await import('../../import/json-preview')).getJsonFieldPreview(path)
  },

  async inspectBatchFiles(
    paths: string[],
    files: DuplicateCheckItem[]
  ): Promise<DuplicateCheckItem[]> {
    return (await import('../../import/batch-utils')).inspectBatchFiles(files, paths)
  },

  async vcfHeader(path: string): Promise<{ samples: string[]; genomeBuild: string | null }> {
    const { parseVcfHeader } = await import('../../import/vcf/vcf-header-parser')
    const { header } = await parseVcfHeader(path)
    return { samples: header.samples, genomeBuild: header.genomeBuild ?? null }
  },

  async vcfHeaderLines(path: string): Promise<string[]> {
    return (await import('../../import/vcf/read-vcf-header')).readVcfHeaderLines(path)
  },

  /** Of a file of at most `maxBytes`, to read it where a read that hangs would block others. */
  copyFile(path: string, target: string, maxBytes: number): void {
    const { size } = statSync(path)
    if (size > maxBytes) throw new DecompressedSizeExceededError(maxBytes)
    copyFileSync(path, target)
  },

  writeTextFile(path: string, text: string): void {
    beginChange()
    writeFileSync(path, text, 'utf-8')
  },

  removeFile: (path: string): void => rmSync(path, { force: true }),

  /**
   * Creates the temporary file of an export to `path`, with the permissions of the file it
   * will replace. Null when `path` is a device, which is written directly.
   */
  async reserveExportFile(path: string, tempFilePath: string): Promise<FileIdentity | null> {
    const { isDevicePath } = await import('../../workers/export-pipeline')
    if (await isDevicePath(path)) return null
    const mode = (statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777
    const fd = openSync(tempFilePath, 'wx', mode)
    try {
      fchmodSync(fd, mode)
      const { dev, ino } = fstatSync(fd)
      return { dev, ino }
    } catch (error) {
      rmSync(tempFilePath, { force: true })
      throw error
    } finally {
      closeSync(fd)
    }
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}
