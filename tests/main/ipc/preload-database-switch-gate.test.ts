import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createDatabaseSwitchGate,
  type DatabaseSwitchGate
} from '../../../src/preload/database-switch-gate'
import { splitSessionTag } from '../../../src/shared/ipc/desktop-channel-access'

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>

/** A main process that answers a call only when the test says so. */
function setup(): {
  invoke: Invoke
  sent: unknown[][]
  answer: (channel: string, result: unknown) => Promise<void>
  gate: DatabaseSwitchGate
} {
  const sent: unknown[][] = []
  const waiting = new Map<string, (result: unknown) => void>()
  const ipc = {
    invoke: vi.fn((channel: string, ...args: unknown[]) => {
      sent.push([channel, ...args])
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
