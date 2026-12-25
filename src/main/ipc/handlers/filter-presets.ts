import { wrapHandler } from '../errorHandler'
import { expectedArgument } from '../expected-argument'
import { readDb } from '../../database/read-db'
import type { HandlerDependencies } from '../types'
import {
  FilterPresetIdSchema,
  FilterPresetCreateSchema,
  FilterPresetUpdateSchema,
  FilterPresetReorderSchema
} from '../../../shared/types/ipc-schemas'
import { mainLogger } from '../../services/MainLogger'

/**
 * Filter preset IPC handlers
 *
 * Channels: presets:list, presets:create, presets:update, presets:delete, presets:reorder
 */
export function registerFilterPresetHandlers({
  ipcMain,
  getDb,
  getDbManager
}: HandlerDependencies): void {
  ipcMain.handle('presets:list', async () => {
    return wrapHandler(async () => {
      const session = getDbManager().getCurrentSession()
      if (session.capabilities.backend === 'postgres') {
        return await session.getReadExecutor().execute({ type: 'presets:list', params: [] })
      }
      return await readDb(getDb(), 'presets:list')
    })
  })

  ipcMain.handle('presets:create', async (_event, params: unknown) => {
    return wrapHandler(async () => {
      const validated = FilterPresetCreateSchema.safeParse(params)
      if (!validated.success) {
        mainLogger.error(`Invalid presets:create params: ${validated.error.message}`, 'presets')
        throw new Error('Invalid preset parameters')
      }
      const session = getDbManager().getCurrentSession()
      return await session
        .getWriteExecutor()
        .execute({ type: 'presets:create', params: [validated.data] })
    })
  })

  ipcMain.handle(
    'presets:update',
    async (_event, id: unknown, updates: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validatedId = FilterPresetIdSchema.safeParse(id)
        if (!validatedId.success) {
          mainLogger.error(`Invalid presets:update id: ${validatedId.error.message}`, 'presets')
          throw new Error('Invalid preset ID')
        }
        const validatedUpdates = FilterPresetUpdateSchema.safeParse(updates)
        if (!validatedUpdates.success) {
          mainLogger.error(
            `Invalid presets:update params: ${validatedUpdates.error.message}`,
            'presets'
          )
          throw new Error('Invalid preset update parameters')
        }
        const session = getDbManager().getCurrentSession()
        return await session.getWriteExecutor().execute({
          type: 'presets:update',
          params: [validatedId.data, validatedUpdates.data],
          expected: expectedArgument('presets:update', expected)
        })
      })
    }
  )

  ipcMain.handle('presets:delete', async (_event, id: unknown, expected: unknown) => {
    return wrapHandler(async () => {
      const validatedId = FilterPresetIdSchema.safeParse(id)
      if (!validatedId.success) {
        mainLogger.error(`Invalid presets:delete id: ${validatedId.error.message}`, 'presets')
        throw new Error('Invalid preset ID')
      }
      const session = getDbManager().getCurrentSession()
      await session.getWriteExecutor().execute({
        type: 'presets:delete',
        params: [validatedId.data],
        expected: expectedArgument('presets:delete', expected)
      })
      return undefined
    })
  })

  ipcMain.handle('presets:reorder', async (_event, items: unknown) => {
    return wrapHandler(async () => {
      const validated = FilterPresetReorderSchema.safeParse(items)
      if (!validated.success) {
        mainLogger.error(`Invalid presets:reorder params: ${validated.error.message}`, 'presets')
        throw new Error('Invalid reorder parameters')
      }
      const session = getDbManager().getCurrentSession()
      await session
        .getWriteExecutor()
        .execute({ type: 'presets:reorder', params: [validated.data] })
      return undefined
    })
  })
}
