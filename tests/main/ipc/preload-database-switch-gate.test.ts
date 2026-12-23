import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDatabaseSwitchGate,
  SWITCHED_MESSAGE,
  type DatabaseSwitchGate
} from '../../../src/preload/database-switch-gate'

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>

/** A main process that answers a call only when the test says so. */
function setup(): {
  invoke: Invoke
  sent: string[]
  answer: (channel: string, result: unknown) => Promise<void>
  gate: DatabaseSwitchGate
} {
  const sent: string[] = []
  const waiting = new Map<string, (result: unknown) => void>()
  const ipc = {
    invoke: vi.fn((channel: string) => {
      sent.push(channel)
      return new Promise((resolve) => waiting.set(channel, resolve))
    })
  }
  const gate = createDatabaseSwitchGate()
  gate.install(ipc as never)
  return {
    gate,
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

  it('sends calls that cancel or clean up at once, whatever the switch does', async () => {
    const { invoke, sent } = setup()
    void invoke('database:open', '/b.db')
    const cancels = ['import', 'export', 'jobs', 'vep', 'batch-import'].map((d) => `${d}:cancel`)
    cancels.push('cohort:geneBurdenCancel', 'batch-import:cleanupZipTemp')
    for (const channel of cancels) void invoke(channel)
    expect(sent).toEqual(['database:open', ...cancels])
  })

  it('sends what waited for the encryption of the open database', async () => {
    const { invoke, sent, answer } = setup()
    void invoke('database:migrateToEncrypted', {})
    void invoke('tags:create')
    expect(sent).toEqual(['database:migrateToEncrypted'])
    await answer('database:migrateToEncrypted', { success: true })
    expect(sent).toEqual(['database:migrateToEncrypted', 'tags:create'])
  })
})

describe('a switch that the page announces', () => {
  afterEach(() => vi.useRealTimers())

  async function switched(): Promise<ReturnType<typeof setup>> {
    const page = setup()
    expect(await page.gate.finishWrites()).toBe(true)
    void page.invoke('database:open', '/b.db')
    await page.answer('database:open', { success: true })
    return page
  }

  it('refuses the writes of the old views until they are gone', async () => {
    const { invoke, sent, gate } = await switched()
    await expect(invoke('annotations:upsertPerCase', 7)).rejects.toThrow(SWITCHED_MESSAGE)
    void invoke('cases:list')
    gate.viewsReplaced()
    void invoke('tags:create')
    expect(sent).toEqual(['database:open', 'cases:list', 'tags:create'])
  })

  it('sends writes again when the signal does not come', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const page = setup()
    const ready = page.gate.finishWrites()
    await vi.advanceTimersByTimeAsync(100)
    await ready
    void page.invoke('database:open', '/b.db')
    void page.answer('database:open', { success: true })
    await vi.advanceTimersByTimeAsync(1)
    await expect(page.invoke('tags:create')).rejects.toThrow(SWITCHED_MESSAGE)
    await vi.advanceTimersByTimeAsync(5000)
    void page.invoke('tags:create')
    expect(page.sent).toEqual(['database:open', 'tags:create'])
  })

  it('waits for a save that reads before it writes', async () => {
    const { invoke, sent, answer, gate } = setup()
    const save = invoke('case-metadata:get', 1).then(() => invoke('case-metadata:upsert', 1))
    let isDone = false
    const done = gate.finishWrites().then((answered) => (isDone = answered))
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(isDone).toBe(false)
    await answer('case-metadata:get', {})
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(sent).toContain('case-metadata:upsert')
    expect(isDone).toBe(false)
    await answer('case-metadata:upsert', {})
    await save
    expect(await done).toBe(true)
  })

  it('does not wait for runs and table reads, and gives up on a save that takes too long', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { invoke, gate } = setup()
    for (const channel of ['cohort:variants', 'variants:query', 'import:start'])
      void invoke(channel)
    const quiet = gate.finishWrites()
    await vi.advanceTimersByTimeAsync(100)
    expect(await quiet).toBe(true)

    void invoke('annotations:upsertPerCase', 7)
    const tooLong = gate.finishWrites()
    await vi.advanceTimersByTimeAsync(5100)
    expect(await tooLong).toBe(false)
  })
})
