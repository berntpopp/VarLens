import { expect, it, vi } from 'vitest'
import { registerPanelHandlers } from '../../../src/main/ipc/handlers/panels'

it('panels:setGenes refuses an HGNC ID Postgres cannot index and says so', async () => {
  const execute = vi.fn()
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  registerPanelHandlers({
    ipcMain: { handle: (channel: string, handler: never) => handlers.set(channel, handler) },
    getDbManager: () => ({
      getCurrentSession: () => ({ getWriteExecutor: () => ({ execute }) })
    })
  } as never)
  const setGenes = (hgncId: string): Promise<unknown> =>
    handlers.get('panels:setGenes')!(undefined, {
      panelId: 1,
      genes: [{ hgncId, symbol: 'BRCA1' }]
    })

  expect(await setGenes('x'.repeat(201))).toMatchObject({
    code: 'INVALID_PARAMETERS',
    userMessage: 'The HGNC ID of a gene is too long. It can have at most 200 characters.'
  })
  expect(execute).not.toHaveBeenCalled()

  await setGenes('HGNC:1100')
  expect(execute).toHaveBeenCalledTimes(1)
})
