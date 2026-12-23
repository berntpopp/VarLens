import { describe, expect, it, vi } from 'vitest'
import {
  holdWritesDuringDatabaseSwitch,
  SWITCHED_MESSAGE
} from '../../../src/preload/database-switch-gate'

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>

/** A main process that answers a call only when the test says so. */
function setup(): {
  invoke: Invoke
  sent: string[]
  answer: (channel: string, result: unknown) => Promise<void>
} {
  const sent: string[] = []
  const waiting = new Map<string, (result: unknown) => void>()
  const ipc = {
    invoke: vi.fn((channel: string) => {
      sent.push(channel)
      return new Promise((resolve) => waiting.set(channel, resolve))
    })
  }
  holdWritesDuringDatabaseSwitch(ipc as never)
  return {
    invoke: (channel, ...args) => ipc.invoke(channel, ...(args as [])),
    sent,
    answer: async (channel, result) => {
      waiting.get(channel)?.(result)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
}

describe('writes while the database is switched', () => {
  it.each(['database:open', 'database:create', 'database:postgresProfileOpen'])(
    'refuses a write made during a successful %s',
    async (channel) => {
      const { invoke, sent, answer } = setup()
      void invoke(channel, '/b.db')
      const write = invoke('annotations:upsertPerCase', 7, 70, {})
      const refused = expect(write).rejects.toThrow(SWITCHED_MESSAGE)
      expect(sent).toEqual([channel])

      await answer(channel, { success: true, info: { path: '/b.db' } })
      await refused
      expect(sent).toEqual([channel])
    }
  )

  it.each([
    { success: false, needsPassword: true },
    { code: 'DATABASE_ERROR', message: 'broken' }
  ])('sends it when the switch fails with %o', async (failure) => {
    const { invoke, sent, answer } = setup()
    void invoke('database:open', '/b.db')
    const write = invoke('tags:create', { name: 'T' })
    await answer('database:open', failure)
    expect(sent).toEqual(['database:open', 'tags:create'])
    await answer('tags:create', { id: 1 })
    await expect(write).resolves.toEqual({ id: 1 })
  })

  it('holds deletions, imports, analyses, exports and unknown calls, but no reads', async () => {
    const { invoke, sent } = setup()
    void invoke('database:open', '/b.db')
    const held = ['cases:startDelete', 'import:start', 'cohort:geneBurdenCompare', 'export:cohort']
    for (const channel of [...held, 'something:new']) void invoke(channel)
    for (const channel of ['cases:list', 'system:version', 'database:info']) void invoke(channel)
    expect(sent).toEqual(['database:open', 'cases:list', 'system:version', 'database:info'])
  })

  it('sends writes at once before and after a switch', async () => {
    const { invoke, sent, answer } = setup()
    void invoke('tags:create')
    void invoke('database:open', '/b.db')
    await answer('database:open', { success: true })
    void invoke('tags:update')
    expect(sent).toEqual(['tags:create', 'database:open', 'tags:update'])
  })

  it('waits for the last of two switches when the first one fails', async () => {
    const { invoke, sent, answer } = setup()
    void invoke('database:open', '/b.db')
    void invoke('database:create', '/c.db')
    const refused = expect(invoke('tags:create')).rejects.toThrow(SWITCHED_MESSAGE)
    await answer('database:open', { success: false })
    expect(sent).not.toContain('tags:create')
    await answer('database:create', { success: true })
    await refused
  })
})
