import { vi } from 'vitest'

import type { StorageReadTask } from '../../../src/main/storage/read-executor'
import type { DispatcherDeps } from '../../../src/web/server/dispatcher'

export function makeDeps(): {
  deps: DispatcherDeps
  execute: ReturnType<typeof vi.fn>
  writeExecute: ReturnType<typeof vi.fn>
  importSingleFile: ReturnType<typeof vi.fn>
  importMultiFile: ReturnType<typeof vi.fn>
  reply: { code: ReturnType<typeof vi.fn> }
} {
  const execute = vi.fn(async (task: StorageReadTask) => ({ task }))
  const writeExecute = vi.fn(async (task: unknown) => ({ task }))
  const importSingleFile = vi.fn(async () => ({
    caseId: 11,
    variantCount: 2,
    skipped: 0,
    errors: [],
    elapsed: 12
  }))
  const importMultiFile = vi.fn(async () => ({
    caseId: 11,
    variantCount: 2,
    skipped: 0,
    errors: [],
    files: [],
    elapsed: 12
  }))
  const isAccountsEnabled = vi.fn(async () => false)
  const createUser = vi.fn(async () => ({ id: 2, username: 'analyst' }))
  const listUsers = vi.fn(async () => [{ id: 1, username: 'admin', role: 'admin' }])
  const deactivateUser = vi.fn(async () => undefined)
  const resetPassword = vi.fn(async () => undefined)
  const setRole = vi.fn(async () => undefined)
  const reactivateUser = vi.fn(async () => undefined)
  const publish = vi.fn()
  const deps = {
    session: {
      capabilities: { backend: 'postgres' },
      getReadExecutor: () => ({ execute }),
      getWriteExecutor: () => ({ execute: writeExecute }),
      getImportExecutor: () => ({ importSingleFile, importMultiFile, cancel: vi.fn() }),
      listCases: vi.fn(async () => [{ id: 1, name: 'Case A' }]),
      health: vi.fn()
    },
    authService: {
      isAccountsEnabled,
      createUser,
      listUsers,
      deactivateUser,
      resetPassword,
      invalidateUser: vi.fn(),
      getUser: vi.fn(async (username: string) => ({ id: 2, username })),
      setRole,
      reactivateUser
    },
    events: {
      publish,
      publishToUserAndAdmins: vi.fn(),
      publishHint: vi.fn(),
      closeSession: vi.fn(),
      reopenSession: vi.fn(),
      closeUser: vi.fn()
    }
  } as unknown as DispatcherDeps
  return {
    deps,
    execute,
    writeExecute,
    importSingleFile,
    importMultiFile,
    reply: { code: vi.fn() }
  }
}

/**
 * Give every request a signed-in session, as the real session preHandler
 * (src/web/server/auth.ts) does for authenticated traffic. The dispatcher's
 * `secure()` wrapper refuses anonymous calls to non-public methods.
 */
export function withSession(
  app: { addHook: (name: 'preHandler', hook: (request: never) => Promise<void>) => unknown },
  role: 'viewer' | 'analyst' | 'admin' = 'admin',
  username = role
): void {
  app.addHook('preHandler', async (request: never) => {
    const target = request as { session?: unknown }
    target.session ??= {
      user: { id: 1, username, role, passwordChangedAt: null }
    }
  })
}

/**
 * The import start calls answer as soon as the import is accepted. Start one
 * and wait for its result through `<domain>:status`, as a client that missed
 * the completion event would. A refusal is returned as the result.
 */
export async function startImportAndAwaitResult(
  key: 'import:start' | 'import:startMultiFile' | 'batch-import:start',
  overrides: Record<string, { handle: (...args: never[]) => unknown }>,
  args: unknown[],
  request: unknown,
  reply: unknown,
  deps: DispatcherDeps
): Promise<{ accepted: unknown; result?: unknown; error?: unknown }> {
  const call = (callKey: string, callArgs: unknown[]): unknown =>
    (overrides[callKey].handle as (...a: unknown[]) => unknown)(callArgs, request, reply, deps)
  const accepted = (await call(key, args)) as { accepted?: boolean; runId?: string }
  if (accepted?.accepted !== true) return { accepted, result: accepted }
  // Not a timer: some callers fake them.
  const deadline = performance.now() + 10_000
  while (performance.now() < deadline) {
    const { state, result, error } = (await call(`${key.split(':')[0]}:status`, [
      accepted.runId
    ])) as { state: string; result?: unknown; error?: unknown }
    if (state === 'completed') return { accepted, result }
    if (state === 'failed') return { accepted, error }
    if (state !== 'running') throw new Error(`import run ${state}`)
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('import run did not finish')
}

export async function startBatchAndAwaitResult(
  overrides: Record<string, { handle: (...args: never[]) => unknown }>,
  args: unknown[],
  request: unknown,
  reply: unknown,
  deps: DispatcherDeps
): Promise<{ accepted: unknown; result: unknown }> {
  const { accepted, result, error } = await startImportAndAwaitResult(
    'batch-import:start',
    overrides,
    args,
    request,
    reply,
    deps
  )
  if (error !== undefined) throw new Error('batch run failed')
  return { accepted, result }
}
