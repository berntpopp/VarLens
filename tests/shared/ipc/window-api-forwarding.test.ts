/**
 * Contract of the assembled preload surface: every `window.api` method
 * forwards every argument it is given.
 *
 * TypeScript cannot check this. A wrapper that declares fewer parameters than
 * the contract is assignable to it, so an argument added later is dropped in
 * silence. That is how the genome build got lost on its way to VEP, MyVariant
 * and SpliceAI, and earlier the recovery passphrase of `database.create`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WINDOW_API_SAMPLE_ARGS } from '../types/window-api-sample-args'

type AnyMethod = (...args: unknown[]) => unknown

const { invoke, on, send, removeListener } = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  send: vi.fn(),
  removeListener: vi.fn()
}))

vi.mock('electron', () => ({
  ipcRenderer: { invoke, on, send, removeListener },
  webUtils: { getPathForFile: (file: { path: string }) => file.path }
}))

import { createDatabaseApi } from '../../../src/preload/domains/database'
import { createWindowApi } from '../../../src/preload/window-api/create-window-api'

const api = createWindowApi() as unknown as Record<string, Record<string, AnyMethod>>
const samples = WINDOW_API_SAMPLE_ARGS as unknown as Record<string, Record<string, unknown[]>>

const methods = Object.entries(samples).flatMap(([domain, entries]) =>
  Object.entries(entries).map(([method, args]) => ({
    name: `${domain}.${method}`,
    domain,
    method,
    args
  }))
)
const isEvent = (method: string): boolean => /^on[A-Z]/.test(method)

/** Arguments the desktop preload leaves out on purpose, by parameter index. */
const NOT_FORWARDED: Record<string, { index: number; reason: string }> = {
  'variants.query': {
    index: 7,
    reason: 'keyset cursor: web/PostgreSQL only, see src/shared/types/variant-paging.ts'
  },
  'export.variants': { index: 3, reason: 'web only: desktop reads the format off the save dialog' },
  'export.cohort': { index: 1, reason: 'web only: desktop reads the format off the save dialog' }
}

/** Methods whose arguments are transformed; each has its own test. */
const TRANSFORMED = new Set(['import.enrollDroppedFiles'])

/** Answered in the preload, without a call. */
const NO_CALL = new Set([
  'cohort.resumeAssociation', // web only
  'database.finishWrites',
  'database.onQuit',
  'database.viewsReplaced'
])

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined)
  on.mockReset()
  removeListener.mockReset()
})

describe('window.api argument forwarding', () => {
  it('has exactly the methods of the WindowAPI contract', () => {
    const exposed = Object.entries(api).flatMap(([domain, entries]) =>
      Object.keys(entries).map((method) => `${domain}.${method}`)
    )
    expect(exposed.sort()).toEqual(methods.map(({ name }) => name).sort())
  })

  it.each(
    methods.filter(
      ({ name, domain, method }) =>
        domain !== 'perf' && !isEvent(method) && !TRANSFORMED.has(name) && !NO_CALL.has(name)
    )
  )('$name sends all of its $args.length arguments', async ({ name, domain, method, args }) => {
    const sentinels = args.map((_, index) => `argument-${index}`)
    await api[domain][method](...sentinels)

    expect(invoke).toHaveBeenCalledTimes(1)
    const payload = JSON.stringify(invoke.mock.calls[0].slice(1))
    const dropped = sentinels.filter((sentinel) => !payload.includes(sentinel))
    const exempt = NOT_FORWARDED[name]
    expect(dropped).toEqual(exempt === undefined ? [] : [`argument-${exempt.index}`])
  })

  it('cohort.resumeAssociation finds no analysis of another page on desktop', async () => {
    const onFound = vi.fn()
    expect(await api.cohort.resumeAssociation(onFound)).toBeNull()
    expect(onFound).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('database.onQuit answers main once the page has saved, or at once when none registered', async () => {
    const database = createDatabaseApi()
    const [, ask] = on.mock.calls.find(([channel]) => channel === 'database:saveForQuit') as [
      string,
      (event: unknown, request: number) => void
    ]
    ask({}, 1)
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('database:savedForQuit', 1))

    let saved!: () => void
    const unsubscribe = database.onQuit(() => new Promise((done) => (saved = done)))
    ask({}, 2)
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(1)
    saved()
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith('database:savedForQuit', 2))

    unsubscribe()
    ask({}, 3)
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith('database:savedForQuit', 3))
  })

  it.each(methods.filter(({ name, method }) => isEvent(method) && !NO_CALL.has(name)))(
    '$name delivers the payload and unsubscribes',
    ({ domain, method }) => {
      const callback = vi.fn()
      const unsubscribe = api[domain][method](callback) as () => void
      const [channel, listener] = on.mock.calls[0] as [string, (...args: unknown[]) => void]

      listener({}, { value: 1 })
      expect(callback).toHaveBeenCalledWith({ value: 1 })

      unsubscribe()
      expect(removeListener).toHaveBeenCalledWith(channel, listener)
    }
  )
})
