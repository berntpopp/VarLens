/**
 * Web `import.start`, `import.startMultiFile` and `batchImport.start`: the
 * server accepts the import and answers at once (src/web/server/import-runs.ts);
 * the request is not held open for the import. The caller still gets a promise
 * of the result, as on desktop. It settles from whichever arrives first:
 *
 *   - `<domain>:complete` for this run id (the result)
 *   - `<domain>:failed` for this run id (the error envelope)
 *   - a `<domain>:status` poll: once whenever the event stream reports it
 *     could not replay what was missed, and on a slow timer in case the
 *     stream died quietly. A poll that is refused (signed out, role removed)
 *     settles the promise with that error, and so do five failed polls in a
 *     row: the caller is never left waiting forever.
 *
 * A start call whose answer is lost (proxy, network) may have started the
 * import all the same, so the run is asked for before that is an error.
 *
 * A reload loses this promise but not the import: the job keeps running, shows
 * up in the jobs list, can be cancelled there, and its result stays readable
 * through the status call.
 */
import type { ImportFieldProfile } from '../../shared/config/import-fields.config'
import { EVENTS_RESYNC_DOM_EVENT } from '../../shared/ipc/domains/jobs'
import type { BatchResult, DuplicateChoice } from '../../shared/types/api'
import {
  ErrorCode,
  isIpcError,
  type IpcResult,
  type SerializableError
} from '../../shared/types/errors'

/** Safety-net poll while an import runs; events normally settle it long before. */
export const RUN_STATUS_POLL_MS = 15_000

type Invoke = (domain: string, method: string, args: unknown[]) => Promise<unknown>
type Subscribe = <T>(type: string, callback: (payload: T) => void) => () => void

interface RunStatus<R> {
  state: 'running' | 'completed' | 'failed' | 'unknown'
  result?: R
  error?: SerializableError
}

function isAccepted(value: unknown): value is { accepted: true; runId: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { accepted?: unknown }).accepted === true
  )
}

const LOST_RUN: SerializableError = {
  code: ErrorCode.UNKNOWN,
  message: 'import run is no longer known to the server',
  userMessage:
    'The server no longer knows this import: it was probably interrupted by a restart. Check the case list, then import what is missing again.'
}

/** The import itself is not affected by any of these; only this page stopped following it. */
const STILL_RUNNING =
  'The import may still be running on the server: check the background tasks and the case list.'

const UNREADABLE_RUN: SerializableError = {
  code: ErrorCode.UNKNOWN,
  message: 'import status could not be read',
  userMessage: `The state of this import could not be read from the server. ${STILL_RUNNING}`
}

const AUTH_CODES = new Set<string>([ErrorCode.UNAUTHENTICATED, ErrorCode.FORBIDDEN])
/** Consecutive failed status polls after which the promise settles with an error. */
export const MAX_FAILED_POLLS = 5

/** A 401/403 that came back without an error envelope (the transport throws those). */
function authErrorFromTransport(error: unknown): SerializableError | null {
  const status = /: (401|403) /.exec(error instanceof Error ? error.message : '')?.[1]
  if (status === undefined) return null
  const signedOut = status === '401'
  return {
    code: signedOut ? ErrorCode.UNAUTHENTICATED : ErrorCode.FORBIDDEN,
    message: `import status refused with HTTP ${status}`,
    userMessage: `${signedOut ? 'You were signed out' : 'You are no longer allowed to follow this import'}. ${STILL_RUNNING}`
  }
}

interface RunDeps {
  invoke: Invoke
  subscribe: Subscribe
  pollMs?: number
}

export interface ImportRunCall {
  domain: 'import' | 'batch-import'
  method: string
  /** Includes the run id. */
  args: unknown[]
  runId: string
}

/** Not `crypto.randomUUID`: browsers have it only on HTTPS pages. */
export function newRunId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function startBatchImportRun(
  args: [
    string[],
    DuplicateChoice,
    string | undefined,
    string,
    (string | undefined)?,
    { fieldProfile?: ImportFieldProfile }?
  ],
  deps: RunDeps
): Promise<IpcResult<BatchResult>> {
  return startImportRun({ domain: 'batch-import', method: 'start', args, runId: args[3] }, deps)
}

export async function startImportRun<R extends object>(
  { domain, method, args, runId }: ImportRunCall,
  deps: RunDeps
): Promise<IpcResult<R>> {
  let settle: (value: IpcResult<R>) => void = () => undefined
  const settled = new Promise<IpcResult<R>>((resolve) => {
    settle = resolve
  })

  // Subscribe before starting: a small import can finish before the start
  // call has returned.
  const unsubscribe = [
    deps.subscribe<R & { runId?: string }>(`${domain}:complete`, (payload) => {
      if (payload.runId !== runId) return
      const result: R & { runId?: string } = { ...payload }
      delete result.runId
      settle(result)
    }),
    deps.subscribe<{ runId?: string; error?: SerializableError }>(`${domain}:failed`, (payload) => {
      if (payload.runId === runId) settle(payload.error ?? LOST_RUN)
    })
  ]

  const readStatus = (): Promise<RunStatus<R> | SerializableError> =>
    deps.invoke(domain, 'status', [runId]) as Promise<RunStatus<R> | SerializableError>
  const settleFrom = (status: RunStatus<R>): void => {
    if (status.state === 'completed' && status.result !== undefined) settle(status.result)
    else if (status.state === 'failed') settle(status.error ?? LOST_RUN)
    else if (status.state === 'unknown') settle(LOST_RUN)
  }

  let polling = false
  let failedPolls = 0
  const pollFailed = (): void => {
    failedPolls++
    if (failedPolls >= MAX_FAILED_POLLS) settle(UNREADABLE_RUN)
  }
  const poll = async (): Promise<void> => {
    if (polling) return
    polling = true
    try {
      const status = await readStatus()
      if (isIpcError(status)) {
        // Signed out or demoted while the import runs: no later poll can succeed.
        if (AUTH_CODES.has(status.code)) settle(status)
        else pollFailed()
        return
      }
      failedPolls = 0
      settleFrom(status)
    } catch (error) {
      const denied = authErrorFromTransport(error)
      if (denied !== null) settle(denied)
      // Offline or the server is restarting: later polls or an event decide,
      // but not forever.
      else pollFailed()
    } finally {
      polling = false
    }
  }
  const onResync = (): void => void poll()

  /** The start call got no usable answer: did it reach the server? Settles the run if not. */
  const recoverStart = async (startError: unknown): Promise<void> => {
    const status = await readStatus().catch(() => null)
    // Nobody can tell now; the import may have started.
    if (status === null || isIpcError(status)) settle(UNREADABLE_RUN)
    else if (status.state === 'unknown') throw startError
    else settleFrom(status)
  }

  let timer: ReturnType<typeof setInterval> | undefined
  const cleanup = (): void => {
    for (const off of unsubscribe) off()
    if (timer !== undefined) clearInterval(timer)
    if (typeof window !== 'undefined') window.removeEventListener(EVENTS_RESYNC_DOM_EVENT, onResync)
  }

  try {
    try {
      const started = await deps.invoke(domain, method, args)
      // Refused (validation, another import running, role): nothing was started.
      if (!isAccepted(started)) return started as IpcResult<R>
    } catch (error) {
      await recoverStart(error)
    }
    timer = setInterval(() => void poll(), deps.pollMs ?? RUN_STATUS_POLL_MS)
    if (typeof window !== 'undefined') window.addEventListener(EVENTS_RESYNC_DOM_EVENT, onResync)
    return await settled
  } finally {
    cleanup()
  }
}
