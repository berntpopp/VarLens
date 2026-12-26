import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDatabaseSwitchGate,
  type DatabaseSwitchGate
} from '../../../src/preload/database-switch-gate'
import { DATABASE_CONFIG } from '../../../src/shared/config'
import { splitSessionTag } from '../../../src/shared/ipc/desktop-channel-access'

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>

/** A main process that answers a call only when the test says so. */
function setup(): {
  invoke: Invoke
  sent: unknown[][]
  answer: (channel: string, result: unknown) => Promise<void>
  fail: (channel: string, error: Error) => void
  gate: DatabaseSwitchGate
} {
  const sent: unknown[][] = []
  const waiting = new Map<string, (result: unknown) => void>()
  const failing = new Map<string, (error: Error) => void>()
  const ipc = {
    invoke: vi.fn((channel: string, ...args: unknown[]) => {
      sent.push([channel, ...args])
      return new Promise((resolve, reject) => {
        waiting.set(channel, resolve)
        failing.set(channel, reject)
      })
    })
  }
  const gate = createDatabaseSwitchGate()
  gate.install(ipc as never)
  return {
    gate,
    invoke: (channel, ...args) => ipc.invoke(channel, ...(args as [])),
    sent,
    fail: (channel, error) => failing.get(channel)?.(error),
    answer: async (channel, result) => {
      waiting.get(channel)?.(result)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
}

describe('the database that a call is meant for', () => {
  const WRITES = [
    'annotations:upsertPerCase',
    'cases:startDelete',
    'import:start',
    'cohort:geneBurdenCompare',
    'export:cohort',
    'auth:changePassword',
    'something:new'
  ]

  it('is the one the page showed last, whatever is opened meanwhile', () => {
    const { invoke, sent, gate } = setup()
    gate.viewsReplaced('a')
    void invoke('database:open', '/b.db')
    for (const channel of WRITES) void invoke(channel, 7)
    expect(sent.slice(1).map(([, ...args]) => splitSessionTag(args))).toEqual(
      WRITES.map(() => ({ args: [7], sessionId: 'a' }))
    )
    gate.viewsReplaced('b')
    void invoke('tags:create')
    expect(splitSessionTag(sent.at(-1)!).sessionId).toBe('b')
  })

  it('is not named before the page has shown one', () => {
    const { invoke, sent } = setup()
    void invoke('tags:create', { name: 'T' })
    expect(sent).toEqual([['tags:create', { name: 'T' }]])
  })

  it('is not named by reads and by calls that need none', () => {
    const { invoke, sent, gate } = setup()
    gate.viewsReplaced('a')
    const others = ['cases:list', 'database:info', 'database:open', 'import:cancel', 'vep:cancel']
    for (const channel of others) void invoke(channel, 1)
    expect(sent).toEqual(others.map((channel) => [channel, 1]))
  })
})

describe('an answer that comes when another database is shown', () => {
  const { OTHER_SHOWN } = DATABASE_CONFIG.MESSAGES

  it('is an error, so what waited for it does not go on', async () => {
    const { invoke, sent, answer, gate } = setup()
    gate.viewsReplaced('a')
    const saving = invoke('cases:list').then(() => invoke('case-metadata:upsertExternalId', 1))
    const isRefused = expect(saving).rejects.toThrow(OTHER_SHOWN)
    gate.viewsReplaced('b')
    await answer('cases:list', [])
    await isRefused
    expect(sent.map(([channel]) => channel)).toEqual(['cases:list'])
  })

  it('is that error too when the call failed', async () => {
    const { invoke, fail, gate } = setup()
    gate.viewsReplaced('a')
    const saving = expect(invoke('tags:create')).rejects.toThrow(OTHER_SHOWN)
    gate.viewsReplaced('b')
    fail('tags:create', new Error('broken'))
    await saving
  })

  it.each([
    'cases:list',
    'database:overview',
    'hpo-data:status',
    'import:selectFile',
    'import:start',
    'something:new'
  ])('is an error for %s', async (channel) => {
    const { invoke, answer, gate } = setup()
    gate.viewsReplaced('a')
    const call = expect(invoke(channel)).rejects.toThrow(OTHER_SHOWN)
    gate.viewsReplaced('b')
    await answer(channel, 1)
    await call
  })

  it.each([
    'auth:currentUser',
    'batch-import:cleanupZipTemp',
    'batch-import:extractZip',
    'database:open',
    'database:recentList',
    'hpo-data:update',
    'jobs:cancel',
    'system:capabilities'
  ])('is handed out for %s, which is for any database', async (channel) => {
    const { invoke, answer, gate } = setup()
    gate.viewsReplaced('a')
    const call = invoke(channel)
    gate.viewsReplaced('b')
    await answer(channel, 1)
    expect(await call).toBe(1)
  })

  it('is handed out while the views stay: at the start and after an encryption', async () => {
    const { invoke, answer, gate } = setup()
    const first = invoke('cases:list')
    gate.viewsReplaced('a', true)
    const second = invoke('tags:list')
    gate.viewsReplaced('a2', true)
    await answer('cases:list', 1)
    await answer('tags:list', 2)
    expect([await first, await second]).toEqual([1, 2])
  })

  it('is no longer waited for by the next switch', async () => {
    const { invoke, answer, gate } = setup()
    gate.viewsReplaced('a')
    const save = invoke('tags:create').catch(() => undefined)
    gate.viewsReplaced('b')
    await answer('tags:create', 1)
    await save
    expect(await gate.finishWrites()).toBe(true)
  })
})

it('a page that is loaded again first ends what it was opening', async () => {
  const invoke = vi.fn(async () => undefined)
  vi.doMock('electron', () => ({
    contextBridge: { exposeInMainWorld: vi.fn() },
    ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
    webUtils: {}
  }))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await import('../../../src/preload/index')
  expect(invoke.mock.calls).toEqual([['database:cancelSwitch']])
  vi.doUnmock('electron')
  vi.restoreAllMocks()
})

describe('waiting for saves', () => {
  afterEach(() => vi.useRealTimers())

  it('waits for a save that reads before it writes', async () => {
    const { invoke, sent, answer, gate } = setup()
    const save = invoke('case-metadata:get', 1).then(() => invoke('case-metadata:upsert', 1))
    let isDone = false
    const done = gate.finishWrites().then((answered) => (isDone = answered))
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(isDone).toBe(false)
    await answer('case-metadata:get', {})
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(sent.map(([channel]) => channel)).toContain('case-metadata:upsert')
    expect(isDone).toBe(false)
    await answer('case-metadata:upsert', {})
    await save
    expect(await done).toBe(true)
  })

  it('waits only briefly for the reads of a view, and finds nothing unsaved in them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { invoke, gate } = setup()
    // A row was clicked, and the drive does not answer.
    for (const channel of ['annotations:batchGet', 'transcripts:list', 'case-metadata:get'])
      void invoke(channel, 1)
    let isDone: boolean | undefined
    void gate.finishWrites().then((answered) => (isDone = answered))
    await vi.advanceTimersByTimeAsync(1900)
    expect(isDone).toBeUndefined()
    await vi.advanceTimersByTimeAsync(300)
    expect(isDone).toBe(true)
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
