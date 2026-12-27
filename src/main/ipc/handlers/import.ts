import { dialog } from 'electron'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { z } from 'zod'
import { wrapHandler } from '../errorHandler'
import { InvalidParametersError } from '../errors'
import type { HandlerDependencies } from '../types'
import { safeEmit } from '../utils/safeEmit'
import { importDialogFolder, loadSettings, saveSettings } from '../utils/settings-io'
import {
  addAllowedImportPath,
  isStrictlyEnrolledPath,
  isTrustedImportPathEnrollmentToken,
  registerTrustedImportPathEnrollmentToken
} from '../../security/import-path-allowlist'
import {
  ImportFiltersIpcPayloadSchema,
  ImportEnrollDroppedFilesParamsSchema,
  ImportRegisterDroppedFileEnrollmentTokenParamsSchema,
  ImportStartMultiFileParamsSchema,
  ImportStartParamsSchema,
  ImportVcfMultiPreviewParamsSchema,
  ImportVcfPreviewParamsSchema,
  ImportJsonPreviewParamsSchema
} from '../../../shared/ipc/domains/import-schemas'
import { startImport, cancelImport, startMultiFileImport } from './import-logic'
import type { ImportCallbacks, MultiFileImportSpec } from './import-logic'
import { onDriveWhileItAnswers } from '../../services/drive/drive-watch'
import type { StorageSession } from '../../storage/session'
import { IMPORTABLE_VARIANT_EXTENSIONS } from '../../../shared/utils/importable-file'

/**
 * Serializable filter payload sent from the renderer over IPC: a BED file
 * path + padding; the import worker loads the BED file itself.
 */
type ImportFiltersIpcPayload = z.infer<typeof ImportFiltersIpcPayloadSchema>

function throwUnallowedImportPath(channel: string, filePath: string, label = 'filePath'): never {
  throw new InvalidParametersError(
    `${channel}: ${label} is not in the allowed import paths: ${filePath}`,
    'The selected file is not in an allowed location.'
  )
}

function isSupportedDroppedVcf(filePath: string): boolean {
  if (!isAbsolute(filePath) || resolve(filePath) !== filePath) return false
  const lower = filePath.toLowerCase()
  return lower.endsWith('.vcf') || lower.endsWith('.vcf.gz')
}

/** Those of `filePaths` that are files, after they are enrolled. */
async function enrollRegularFiles(filePaths: string[]): Promise<string[]> {
  if (filePaths.length === 0) return []
  const files = await onDriveWhileItAnswers('regularFiles', filePaths)
  for (const filePath of files) await addAllowedImportPath(filePath)
  return files
}

async function enrollTrustedSiblingBeds(
  siblingBedFiles: string[],
  selectedVcfPaths: string[]
): Promise<void> {
  const selectedDirectories = new Set(selectedVcfPaths.map((filePath) => dirname(filePath)))
  await enrollRegularFiles(
    siblingBedFiles.filter((bedFile) => {
      const lower = bedFile.toLowerCase()
      return (
        isAbsolute(bedFile) &&
        resolve(bedFile) === bedFile &&
        selectedDirectories.has(dirname(bedFile)) &&
        (lower.endsWith('.bed') || lower.endsWith('.bed.gz'))
      )
    })
  )
}

/** Shared callbacks that wire logic-layer events to renderer via safeEmit. */
const importCallbacks: ImportCallbacks = {
  onProgress: (data) => safeEmit('import:progress', data),
  // The worker stopped keeping the cohort summary current, or a multi-file
  // append rebuilds it; see import-logic.ts.
  onCohortStale: (data) => safeEmit('cohort:summaryRebuilt', data)
}

export function registerImportHandlers({
  ipcMain,
  getDb,
  getDbManager
}: HandlerDependencies): void {
  const getSession = (): StorageSession => getDbManager().getCurrentSession()
  ipcMain.handle('import:selectFile', async () => {
    return wrapHandler(async () => {
      const settings = await loadSettings()

      const result = await dialog.showOpenDialog({
        title: 'Select Variant File',
        defaultPath: await importDialogFolder(settings),
        properties: ['openFile'],
        filters: [
          { name: 'Variant Files', extensions: [...IMPORTABLE_VARIANT_EXTENSIONS] },
          { name: 'VCF Files', extensions: ['vcf', 'gz'] },
          { name: 'JSON Files', extensions: ['json', 'gz'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      })

      if (result.canceled === true || result.filePaths.length === 0) {
        return null
      }

      const filePath = result.filePaths[0]
      for (const p of result.filePaths) {
        await addAllowedImportPath(p)
      }
      await saveSettings({ ...settings, lastImportDirectory: dirname(filePath) })

      return filePath
    })
  })

  ipcMain.handle(
    'import:start',
    async (_event, filePath: string, caseName: string, vcfOptions?: unknown) => {
      return wrapHandler(async () => {
        const parsed = ImportStartParamsSchema.safeParse([filePath, caseName, vcfOptions])
        if (!parsed.success) {
          throw new InvalidParametersError(`Invalid import:start params: ${parsed.error.message}`)
        }

        const [validatedPath, validatedCaseName, validatedOptions] = parsed.data
        if (!(await isStrictlyEnrolledPath(validatedPath))) {
          throwUnallowedImportPath('import:start', validatedPath)
        }
        return startImport(
          validatedPath,
          validatedCaseName,
          validatedOptions,
          getSession,
          importCallbacks,
          // SQLite only: the cohort summary the import worker maintains.
          getSession().capabilities.backend === 'postgres' ? undefined : getDb
        )
      })
    }
  )

  ipcMain.handle(
    'import:startMultiFile',
    async (
      _event,
      caseName: string,
      files: MultiFileImportSpec[],
      vcfOptions?: unknown,
      filtersPayload?: ImportFiltersIpcPayload
    ) => {
      return wrapHandler(async () => {
        const parsed = ImportStartMultiFileParamsSchema.safeParse([
          caseName,
          files,
          vcfOptions,
          filtersPayload
        ])
        if (!parsed.success) {
          throw new InvalidParametersError(
            `Invalid import:startMultiFile params: ${parsed.error.message}`
          )
        }

        const [validatedCaseName, validatedFiles, validatedOptions, validatedFiltersPayload] =
          parsed.data
        for (const [index, { filePath }] of validatedFiles.entries()) {
          if (!(await isStrictlyEnrolledPath(filePath))) {
            throwUnallowedImportPath('import:startMultiFile', filePath, `files[${index}].filePath`)
          }
        }

        const bedFile = validatedFiltersPayload?.bedFile
        if (
          bedFile !== undefined &&
          bedFile !== null &&
          bedFile !== '' &&
          !(await isStrictlyEnrolledPath(bedFile))
        ) {
          throwUnallowedImportPath('import:startMultiFile', bedFile, 'filtersPayload.bedFile')
        }

        return startMultiFileImport(
          validatedCaseName,
          validatedFiles,
          validatedOptions,
          getSession,
          getDb,
          importCallbacks,
          validatedFiltersPayload
        )
      })
    }
  )

  ipcMain.handle('import:cancel', async () => {
    return wrapHandler(async () => {
      cancelImport()
    })
  })

  ipcMain.handle('import:vcfPreview', async (_event, filePath: string) => {
    return wrapHandler(async () => {
      const parsed = ImportVcfPreviewParamsSchema.safeParse([filePath])
      if (!parsed.success) {
        throw new InvalidParametersError(
          `Invalid import:vcfPreview params: ${parsed.error.message}`
        )
      }

      const [validatedPath] = parsed.data
      if (!(await isStrictlyEnrolledPath(validatedPath))) {
        throwUnallowedImportPath('import:vcfPreview', validatedPath)
      }
      return onDriveWhileItAnswers('vcfPreview', validatedPath)
    })
  })

  ipcMain.handle('import:jsonPreview', async (_event, filePath: unknown) => {
    return wrapHandler(async () => {
      const parsed = ImportJsonPreviewParamsSchema.safeParse([filePath])
      if (!parsed.success) {
        throw new InvalidParametersError(
          `Invalid import:jsonPreview params: ${parsed.error.message}`
        )
      }
      const [validatedPath] = parsed.data
      if (!(await isStrictlyEnrolledPath(validatedPath))) {
        throwUnallowedImportPath('import:jsonPreview', validatedPath)
      }
      return onDriveWhileItAnswers('jsonPreview', validatedPath)
    })
  })

  ipcMain.handle('import:vcfMultiPreview', async (_event, filePaths: string[]) => {
    return wrapHandler(async () => {
      const parsed = ImportVcfMultiPreviewParamsSchema.safeParse([filePaths])
      if (!parsed.success) {
        throw new InvalidParametersError(
          `Invalid import:vcfMultiPreview params: ${parsed.error.message}`
        )
      }

      const [validatedPaths] = parsed.data
      for (const [index, filePath] of validatedPaths.entries()) {
        if (!(await isStrictlyEnrolledPath(filePath))) {
          throwUnallowedImportPath('import:vcfMultiPreview', filePath, `filePaths[${index}]`)
        }
      }
      const preview = await onDriveWhileItAnswers('vcfMultiPreview', validatedPaths)
      await enrollTrustedSiblingBeds(preview.siblingBedFiles, validatedPaths)
      return preview
    })
  })

  // `window.api.import.enrollDroppedFiles` accepts browser File objects, not
  // strings. Preload converts only genuine Electron-backed Files with
  // webUtils.getPathForFile and attaches a preload-held token before invoking
  // this internal channel.
  ipcMain.handle('import:registerDroppedFileEnrollmentToken', async (_event, token: unknown) => {
    return wrapHandler(async () => {
      const parsed = ImportRegisterDroppedFileEnrollmentTokenParamsSchema.safeParse([token])
      if (!parsed.success) {
        throw new InvalidParametersError(
          `Invalid import:registerDroppedFileEnrollmentToken params: ${parsed.error.message}`
        )
      }
      registerTrustedImportPathEnrollmentToken(parsed.data[0])
    })
  })

  ipcMain.handle('import:enrollDroppedFiles', async (_event, filePaths: unknown) => {
    return wrapHandler(async () => {
      const parsed = ImportEnrollDroppedFilesParamsSchema.safeParse([filePaths])
      if (!parsed.success) {
        throw new InvalidParametersError(
          `Invalid import:enrollDroppedFiles params: ${parsed.error.message}`
        )
      }
      const [payload] = parsed.data
      if (!isTrustedImportPathEnrollmentToken(payload.token)) {
        throw new InvalidParametersError(
          'import:enrollDroppedFiles: missing trusted preload enrollment token'
        )
      }
      return enrollRegularFiles(payload.filePaths.filter(isSupportedDroppedVcf))
    })
  })

  ipcMain.handle('import:selectFiles', async () => {
    return wrapHandler(async () => {
      const settings = await loadSettings()

      const result = await dialog.showOpenDialog({
        title: 'Select VCF Files',
        defaultPath: await importDialogFolder(settings),
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'VCF Files', extensions: ['vcf', 'gz'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      })

      if (result.canceled === true || result.filePaths.length === 0) {
        return []
      }

      await saveSettings({ ...settings, lastImportDirectory: dirname(result.filePaths[0]) })
      for (const p of result.filePaths) {
        await addAllowedImportPath(p)
      }
      return result.filePaths
    })
  })

  ipcMain.handle('import:selectBedFile', async () => {
    return wrapHandler(async () => {
      const settings = await loadSettings()

      const result = await dialog.showOpenDialog({
        title: 'Select BED Region File',
        defaultPath: await importDialogFolder(settings),
        properties: ['openFile'],
        filters: [
          { name: 'BED Files', extensions: ['bed', 'gz'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      })

      if (result.canceled === true || result.filePaths.length === 0) {
        return null
      }

      // Persist the directory so the next BED picker opens in the same place
      // (matches the behavior of import:selectFile / import:selectFiles).
      await saveSettings({ ...settings, lastImportDirectory: dirname(result.filePaths[0]) })
      for (const p of result.filePaths) {
        await addAllowedImportPath(p)
      }
      return result.filePaths[0]
    })
  })
}
