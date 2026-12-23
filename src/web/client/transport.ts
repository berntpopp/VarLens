/**
 * HTTP transport for the typed web client: `POST {BASE}/api/<domain>/<method>`
 * with `{ args }`. Application errors come back as `SerializableError` JSON and
 * are returned as IPC error envelopes; transport failures throw.
 */
import {
  ANNOTATION_NOT_ANSWERED,
  annotationWriteTimeoutMs
} from '../../shared/config/annotation-writes.config'
import { WEB_CLIENT_ID_HEADER } from '../../shared/types/annotation-events'
import { ErrorCode, isIpcError } from '../../shared/types/errors'
import { PAGE_USER_HEADER } from '../../shared/types/page-user'
import { noteSignedInUser, pageUserHeaders } from './page-user'
import { sessionEnded } from './session-ended'

// Vite's `base` config materialises here at build time. The browser
// loads the SPA from BASE_URL (e.g. `/varlens/`), so API calls have to
// share that prefix or reverse-proxy path routing won't match.
export const API_BASE = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/api`

/** This tab, for telling its own changes from those announced by others. */
export const CLIENT_ID = Array.from(crypto.getRandomValues(new Uint8Array(9)), (byte) =>
  byte.toString(16).padStart(2, '0')
).join('')

interface InvokeBody {
  args: unknown[]
}

/** Only annotation writes: a later one of the same row must not be overtaken. */
function timeoutMsOf(domain: string, method: string, args: unknown[]): number | null {
  if (domain !== 'annotations') return null
  if (method === 'upsertPerCase' || method === 'upsertGlobal') return annotationWriteTimeoutMs()
  // Tags have no later write to protect and are not read again: their answer is waited for.
  const isTagOnly = Object.keys((args[2] ?? {}) as object).every((field) => field === 'tag_id')
  return method === 'batchUpsertPerCase' && Array.isArray(args[1]) && !isTagOnly
    ? annotationWriteTimeoutMs(args[1].length)
    : null
}

export async function httpInvoke(
  domain: string,
  method: string,
  args: unknown[]
): Promise<unknown> {
  const ms = timeoutMsOf(domain, method, args)
  if (ms === null) return post(domain, method, args)
  const request = new AbortController()
  const timer = setTimeout(
    () => request.abort(new DOMException(ANNOTATION_NOT_ANSWERED, 'TimeoutError')),
    ms
  )
  try {
    return await post(domain, method, args, request.signal)
  } finally {
    clearTimeout(timer)
  }
}

async function post(
  domain: string,
  method: string,
  args: unknown[],
  signal?: AbortSignal
): Promise<unknown> {
  const body: InvokeBody = { args }
  const res = await fetch(`${API_BASE}/${domain}/${method}`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      [WEB_CLIENT_ID_HEADER]: CLIENT_ID,
      ...pageUserHeaders()
    },
    body: JSON.stringify(body),
    signal
  })
  noteSignedInUser(res.headers.get(PAGE_USER_HEADER))
  // Server returns JSON for both success and application errors
  // (SerializableError). Non-2xx with non-JSON body is a transport
  // failure — surface it.
  const text = await res.text()
  if (!res.ok) {
    try {
      const parsed = JSON.parse(text) as unknown
      // Session gone (signed out, revoked, Back into a stale page). A user-mistake 401 (wrong
      // current password) carries no such code.
      if (res.status === 401 && isIpcError(parsed) && parsed.code === ErrorCode.UNAUTHENTICATED) {
        sessionEnded()
      }
      if (isIpcError(parsed)) return parsed
    } catch {
      // Throw below for non-JSON error responses.
    }
    throw new Error(`web rpc ${domain}.${method}: ${res.status} ${res.statusText}: ${text}`)
  }
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`web rpc ${domain}.${method}: ${res.status} ${res.statusText}: ${text}`)
  }
}
