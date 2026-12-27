/**
 * Web calls that start a long operation: `import.start`,
 * `import.startMultiFile`, `batchImport.start`, `cases.delete*` and
 * `cohort.runAssociation`. The server accepts the operation and answers at
 * once (src/web/server/web-runs.ts); the request is not held open for it. The
 * caller still gets a promise of the result, as on desktop. It settles from
 * whichever arrives first:
 *
 *   - the `complete` event for this run id: its result, or for a kind with
 *     large results the news that a status call has it
 *   - the `failed` event for this run id (the error envelope)
 *   - a status poll: once whenever the event stream reports it could not
 *     replay what was missed, and on a slow timer in case the stream died
 *     quietly. A poll that is refused (signed out, role removed) settles the
 *     promise with that error, and so do five failed polls in a row: the
 *     caller is never left waiting forever.
 *
 * A start call whose answer is lost (proxy, network) may have started the
 * operation all the same, so the run is asked for before that is an error.
 *
 * A reload loses this promise but not the operation. An import or a deletion
 * shows up in the jobs list, and can be cancelled there; an analysis is found
 * again by `resumeAssociation`, which follows it from the new page.
 */
import type { ImportFieldProfile } from '../../shared/config/import-fields.config'
import { EVENTS_RESYNC_DOM_EVENT } from '../../shared/ipc/domains/jobs'
import type { BatchResult, DuplicateChoice } from '../../shared/types/api'
import type { EarlierAssociationRun } from '../../shared/types/association-api'
import {
  ErrorCode,
  isIpcError,
  type IpcResult,
  type SerializableError
} from '../../shared/types/errors'

/** Safety-net poll while an operation runs; events normally settle it long before. */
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

/** One kind of run: its status call, its events, and what the user is told when it is lost. */
interface RunKind {
  domain: string
  statusMethod: string
  complete: string
  failed: string
  /** The complete event only says that the result can be read. */
  resultByStatus?: true
  noun: string
  /** The server does not know the run (any more). */
  lost: string
  /** The operation itself is not affected; only this page stopped following it. */
  stillRunning: string
}

const importKind = (domain: 'import' | 'batch-import'): RunKind => ({
  domain,
  statusMethod: 'status',
  complete: `${domain}:complete`,
  failed: `${domain}:failed`,
  noun: 'import',
  lost: 'The server no longer knows this import: it was probably interrupted by a restart. Check the case list, then import what is missing again.',
  stillRunning:
    'The import may still be running on the server: check the background tasks and the case list.'
})

const RUN_KINDS = {
  import: importKind('import'),
  'batch-import': importKind('batch-import'),
  'case-delete': {
    domain: 'cases',
    statusMethod: 'statusOfDelete',
    complete: 'cases:deleteComplete',
    failed: 'cases:deleteFailed',
    noun: 'deletion',
    lost: 'The server no longer knows this deletion: it was probably interrupted by a restart. Check the case list, then delete what is still there again.',
    stillRunning:
      'The deletion may still be running on the server: check the background tasks and the case list.'
  },
  association: {
    domain: 'cohort',
    statusMethod: 'associationStatus',
    complete: 'cohort:associationComplete',
    failed: 'cohort:associationFailed',
    resultByStatus: true,
    noun: 'analysis',
    lost: 'The server no longer has the result of this analysis: it was interrupted by a restart, or not collected within a few minutes. Run the analysis again.',
    stillRunning: 'The analysis may still be running on the server.'
  }
} satisfies Record<string, RunKind>

const AUTH_CODES = new Set<string>([ErrorCode.UNAUTHENTICATED, ErrorCode.FORBIDDEN])
/** Consecutive failed status polls after which the promise settles with an error. */
export const MAX_FAILED_POLLS = 5

/** A 401/403 that came back without an error envelope (the transport throws those). */
function authErrorFromTransport(
  error: unknown,
  { noun, stillRunning }: RunKind
): SerializableError | null {
  const status = /: (401|403) /.exec(error instanceof Error ? error.message : '')?.[1]
  if (status === undefined) return null
  const signedOut = status === '401'
  return {
    code: signedOut ? ErrorCode.UNAUTHENTICATED : ErrorCode.FORBIDDEN,
    message: `${noun} status refused with HTTP ${status}`,
    userMessage: `${signedOut ? 'You were signed out' : `You are no longer allowed to follow this ${noun}`}. ${stillRunning}`
  }
}

interface RunDeps {
  invoke: Invoke
  subscribe: Subscribe
  pollMs?: number
}

interface RunCall {
  kind: keyof typeof RUN_KINDS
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
  return startRun({ kind: 'batch-import', method: 'start', args, runId: args[3] }, deps)
}

export function startRun<R extends object>(
  { kind, method, args, runId }: RunCall,
  deps: RunDeps
): Promise<IpcResult<R>> {
  return settleRun(kind, runId, deps, () => deps.invoke(RUN_KINDS[kind].domain, method, args))
}

/** The user's latest analysis, whichever page started it; null when there is nothing to show. */
export async function resumeAssociation(
  onFound: (run: EarlierAssociationRun) => void,
  deps: RunDeps
): Promise<IpcResult<object | null>> {
  const { domain, statusMethod } = RUN_KINDS.association
  const latest = (await deps.invoke(domain, statusMethod, [])) as
    | SerializableError
    | { state: string; runId?: string; details?: EarlierAssociationRun & { cancelled: boolean } }
  if (isIpcError(latest)) return latest
  const { runId, details } = latest
  if (runId === undefined || details === undefined || details.cancelled) return null
  onFound({ config: details.config, progress: details.progress })
  return settleRun('association', runId, deps)
}

/** Follows a run to its end. `start` begins it; without it, the run is already there. */
async function settleRun<R extends object>(
  kindName: keyof typeof RUN_KINDS,
  runId: string,
  deps: RunDeps,
  start?: () => Promise<unknown>
): Promise<IpcResult<R>> {
  const kind: RunKind = RUN_KINDS[kindName]
  const { domain, noun } = kind
  const lostRun: SerializableError = {
    code: ErrorCode.UNKNOWN,
    message: `${noun} run is no longer known to the server`,
    userMessage: kind.lost
  }
  const unreadableRun: SerializableError = {
    code: ErrorCode.UNKNOWN,
    message: `${noun} status could not be read`,
    userMessage: `The state of this ${noun} could not be read from the server. ${kind.stillRunning}`
  }
  let settle: (value: IpcResult<R>) => void = () => undefined
  const settled = new Promise<IpcResult<R>>((resolve) => {
    settle = resolve
  })

  // Subscribe before starting: a short operation can finish before the start
  // call has returned.
  const unsubscribe = [
    deps.subscribe<R & { runId?: string }>(kind.complete, (payload) => {
      if (payload.runId !== runId) return
      if (kind.resultByStatus) return void poll()
      const result: R & { runId?: string } = { ...payload }
      delete result.runId
      settle(result)
    }),
    deps.subscribe<{ runId?: string; error?: SerializableError }>(kind.failed, (payload) => {
      if (payload.runId === runId) settle(payload.error ?? lostRun)
    })
  ]

  const readStatus = (): Promise<RunStatus<R> | SerializableError> =>
    deps.invoke(domain, kind.statusMethod, [runId]) as Promise<RunStatus<R> | SerializableError>
  const settleFrom = (status: RunStatus<R>): void => {
    if (status.state === 'completed' && status.result !== undefined) settle(status.result)
    else if (status.state === 'failed') settle(status.error ?? lostRun)
    else if (status.state === 'unknown') settle(lostRun)
  }

  let polling = false
  let askAgain = false
  let failedPolls = 0
  const pollFailed = (): void => {
    failedPolls++
    if (failedPolls >= MAX_FAILED_POLLS) settle(unreadableRun)
  }
  const poll = async (): Promise<void> => {
    if (polling) {
      // The answer under way may be older than what this call was made for.
      askAgain = true
      return
    }
    polling = true
    try {
      const status = await readStatus()
      if (isIpcError(status)) {
        // Signed out or demoted while it runs: no later poll can succeed.
        if (AUTH_CODES.has(status.code)) settle(status)
        else pollFailed()
        return
      }
      failedPolls = 0
      settleFrom(status)
    } catch (error) {
      const denied = authErrorFromTransport(error, kind)
      if (denied !== null) settle(denied)
      // Offline or the server is restarting: later polls or an event decide,
      // but not forever.
      else pollFailed()
    } finally {
      polling = false
    }
    if (askAgain) {
      askAgain = false
      await poll()
    }
  }
  const onResync = (): void => void poll()

  /** The start call got no usable answer: did it reach the server? Settles the run if not. */
  const recoverStart = async (startError: unknown): Promise<void> => {
    const status = await readStatus().catch(() => null)
    // Nobody can tell now; it may have started.
    if (status === null || isIpcError(status)) settle(unreadableRun)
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
      const started = await start?.()
      // Refused (validation, another one running, role): nothing was started.
      if (start !== undefined && !isAccepted(started)) return started as IpcResult<R>
    } catch (error) {
      await recoverStart(error)
    }
    timer = setInterval(() => void poll(), deps.pollMs ?? RUN_STATUS_POLL_MS)
    if (typeof window !== 'undefined') window.addEventListener(EVENTS_RESYNC_DOM_EVENT, onResync)
    if (start === undefined) void poll()
    return await settled
  } finally {
    cleanup()
  }
}
