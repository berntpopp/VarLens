import { app, dialog, BrowserWindow, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { wrapHandler } from '../errorHandler'
import type { HandlerDependencies } from '../types'
import { mainLogger } from '../../services/MainLogger'
import {
  addAllowedExportRevealPath,
  isAllowedExportRevealPath
} from '../../security/export-path-allowlist'
import { FilePathSchema } from '../../../shared/types/ipc-schemas'
import { InvalidParametersError } from '../errors'
import { assertNotDatabaseFile } from '../../security/database-path-allowlist'
import {
  CohortSearchParamsSchema,
  VariantExportParamsSchema
} from '../../../shared/api/schemas/export'
import { safeEmit } from '../utils/safeEmit'
import {
  prepareVariantExport,
  exportVariants,
  exportCohort,
  exportPostgresVariants,
  exportPostgresCohort,
  cancelActiveExport
} from './export-logic'
import type { ExportCallbacks } from './export-logic'

const AUTOMATED_EXPORT_DIR_ENV = 'VARLENS_AUTOMATED_EXPORT_DIR'

function isPackagedApp(): boolean {
  try {
    return app?.isPackaged === true
  } catch {
    return false
  }
}

function automatedExportPath(defaultFileName: string): string | null {
  // Never bypass the save dialog in packaged production builds.
  if (isPackagedApp()) return null
  const dir = process.env[AUTOMATED_EXPORT_DIR_ENV]
  if (dir === undefined || dir.trim() === '') return null
  mkdirSync(dir, { recursive: true })
  const safeName = defaultFileName.replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(dir, `${randomUUID()}-${safeName}`)
}

/**
 * Export IPC handlers
 * Channels: export:variants, export:cohort, export:cancel, export:revealInFolder
 */
export function registerExportHandlers({
  ipcMain,
  getDb,
  getDbManager,
  getDbPool
}: HandlerDependencies): void {
  ipcMain.handle('export:cancel', async () => {
    return wrapHandler(async () => ({ cancelled: await cancelActiveExport() }))
  })

  ipcMain.handle('export:revealInFolder', async (_event, filePath: unknown) => {
    return wrapHandler(async () => {
      const validated = FilePathSchema.safeParse(filePath)
      if (!validated.success) {
        throw new InvalidParametersError(
          `Invalid export:revealInFolder params: ${validated.error.message}`
        )
      }
      if (!(await isAllowedExportRevealPath(validated.data))) {
        throw new InvalidParametersError(
          'export:revealInFolder: path has no successful export authority',
          'The exported file is no longer available to reveal.'
        )
      }
      shell.showItemInFolder(validated.data)
      return { success: true }
    })
  })

  ipcMain.handle(
    'export:variants',
    async (_event, caseId: unknown, filters: unknown, caseName: unknown) => {
      return wrapHandler(async () => {
        // ANTI-07: Runtime validation at IPC boundary
        const validated = VariantExportParamsSchema.safeParse({ caseId, filters, caseName })
        if (!validated.success) {
          mainLogger.error(`Invalid export:variants params: ${validated.error.message}`, 'export')
          throw new Error('Invalid parameters')
        }

        mainLogger.debug(`Export handler called with caseId=${validated.data.caseId}`, 'export')

        const isPostgres = getDbManager().getCurrentSession().capabilities.backend === 'postgres'

        // Pre-check count/limit BEFORE showing save dialog to avoid
        // the user picking a file path only to be told the export is too large.
        const preparation = isPostgres
          ? null
          : await prepareVariantExport(
              getDb,
              validated.data.caseId,
              validated.data.filters,
              getDbPool
            )

        const defaultFileName = `${validated.data.caseName.replace(/[^a-z0-9]/gi, '_')}_variants.${isPostgres ? 'csv' : 'xlsx'}`
        let outputFilePath = automatedExportPath(defaultFileName)
        const mainWindow = BrowserWindow.getAllWindows()[0]

        if (outputFilePath === null) {
          if (mainWindow === undefined || mainWindow.isDestroyed()) {
            throw new Error('No window available for export dialog')
          }

          const result = await dialog.showSaveDialog(mainWindow, {
            title: isPostgres ? 'Export Variants to CSV' : 'Export Variants to Excel',
            defaultPath: defaultFileName,
            filters: isPostgres
              ? [
                  { name: 'CSV Files', extensions: ['csv'] },
                  { name: 'All Files', extensions: ['*'] }
                ]
              : [
                  { name: 'Excel Files', extensions: ['xlsx'] },
                  { name: 'All Files', extensions: ['*'] }
                ]
          })

          if (result.canceled === true || result.filePath === undefined || result.filePath === '') {
            return { success: false, cancelled: true }
          }
          await assertNotDatabaseFile(result.filePath, getDbManager)
          outputFilePath = result.filePath
        }

        /** Wire progress events to renderer via safeEmit. */
        const exportCallbacks: ExportCallbacks = {
          onProgress: (data) => {
            if (mainWindow !== undefined && !mainWindow.isDestroyed()) {
              safeEmit('export:progress', data)
            }
          }
        }

        if (isPostgres) {
          // Asked for again: refused when another database was opened during the dialog.
          const session = getDbManager().getCurrentSession()
          const rows = (await session.getReadExecutor().execute({
            type: 'export:variants',
            params: [
              {
                ...validated.data.filters,
                case_id: validated.data.caseId
              }
            ]
          })) as AsyncIterable<Record<string, unknown>>
          const result =
            validated.data.filters.variant_type !== undefined
              ? await exportPostgresVariants(
                  rows,
                  outputFilePath,
                  exportCallbacks,
                  validated.data.filters.variant_type
                )
              : await exportPostgresVariants(rows, outputFilePath, exportCallbacks)
          if (result.success) await addAllowedExportRevealPath(outputFilePath)
          return result
        }

        if (preparation === null) {
          throw new Error('SQLite export preparation was not created')
        }

        const result = await exportVariants(
          getDb,
          preparation.compiled,
          validated.data.filters,
          validated.data.caseName,
          outputFilePath,
          exportCallbacks
        )
        if (result.success) await addAllowedExportRevealPath(outputFilePath)
        return result
      })
    }
  )

  ipcMain.handle('export:cohort', async (_event, params: unknown) => {
    return wrapHandler(async () => {
      // ANTI-07: Runtime validation at IPC boundary
      const validated = CohortSearchParamsSchema.safeParse(params)
      if (!validated.success) {
        mainLogger.error(`Invalid export:cohort params: ${validated.error.message}`, 'export')
        throw new Error('Invalid parameters')
      }

      mainLogger.debug('Cohort export handler called', 'export')
      const isPostgres = getDbManager().getCurrentSession().capabilities.backend === 'postgres'
      const defaultFileName = `cohort_variants_${new Date().toISOString().slice(0, 10)}.${isPostgres ? 'csv' : 'xlsx'}`
      let outputFilePath = automatedExportPath(defaultFileName)
      const mainWindow = BrowserWindow.getAllWindows()[0]

      if (outputFilePath === null) {
        if (mainWindow === undefined || mainWindow.isDestroyed()) {
          mainLogger.warn(
            'Window closed before cohort export dialog, cannot show save dialog',
            'export'
          )
          throw new Error('No window available for export dialog')
        }

        const result = await dialog.showSaveDialog(mainWindow, {
          title: isPostgres ? 'Export Cohort Variants to CSV' : 'Export Cohort Variants to Excel',
          defaultPath: defaultFileName,
          filters: isPostgres
            ? [
                { name: 'CSV Files', extensions: ['csv'] },
                { name: 'All Files', extensions: ['*'] }
              ]
            : [
                { name: 'Excel Files', extensions: ['xlsx'] },
                { name: 'All Files', extensions: ['*'] }
              ]
        })

        if (result.canceled === true || result.filePath === undefined || result.filePath === '') {
          return { success: false, cancelled: true }
        }
        await assertNotDatabaseFile(result.filePath, getDbManager)
        outputFilePath = result.filePath
      }

      /** Wire progress events to renderer via safeEmit. */
      const exportCallbacks: ExportCallbacks = {
        onProgress: (data) => {
          if (mainWindow !== undefined && !mainWindow.isDestroyed()) {
            safeEmit('export:progress', data)
          }
        }
      }

      if (isPostgres) {
        const session = getDbManager().getCurrentSession()
        const rows = (await session.getReadExecutor().execute({
          type: 'export:cohort',
          params: [validated.data]
        })) as AsyncIterable<Record<string, unknown>>
        const result = await exportPostgresCohort(rows, outputFilePath, exportCallbacks)
        if (result.success) await addAllowedExportRevealPath(outputFilePath)
        return result
      }

      const result = await exportCohort(getDb, validated.data, outputFilePath, exportCallbacks)
      if (result.success) await addAllowedExportRevealPath(outputFilePath)
      return result
    })
  })
}
