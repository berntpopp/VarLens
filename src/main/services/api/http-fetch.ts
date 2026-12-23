/**
 * The one fetch every reference API client uses (#126).
 *
 * Node's global fetch (undici) ignores Chromium's proxy settings, so behind a
 * corporate proxy the clients could not reach the network. Desktop main
 * installs Electron's `net.request` at app-ready (Chromium stack: system proxy
 * and PAC; integrated Windows auth works, but there is no credential prompt,
 * so a Basic-auth proxy answers 407). The web server and tests share these
 * clients and must not import `electron`, so they keep the global fetch,
 * looked up per call so test stubs still apply.
 */
import { fetchCheckedRedirects } from './redirects'

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>

/** Upper bound on external API response bodies (20 MiB) to prevent OOM from rogue/malformed upstreams. */
export const MAX_API_RESPONSE_BYTES = 20 * 1024 * 1024

let installed: ApiFetch | null = null

export function setApiFetch(impl: ApiFetch | null): void {
  installed = impl
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const lenHeader = response.headers?.get?.('content-length')
  if (lenHeader !== null && lenHeader !== undefined) {
    const declared = Number(lenHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined)
      throw new Error(`External API response exceeded ${maxBytes} byte limit`)
    }
  }
  const reader = response.body?.getReader?.()
  if (reader === undefined) {
    const ab = await response.arrayBuffer()
    if (ab.byteLength > maxBytes) {
      throw new Error(`External API response exceeded ${maxBytes} byte limit`)
    }
    return new Uint8Array(ab)
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new Error(`External API response exceeded ${maxBytes} byte limit`)
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function wrapBoundedResponse(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal | null
): Response {
  if (response == null || typeof response !== 'object') return response
  // Check upfront Content-Length even for mock responses without body streams.
  const lenHeader = response.headers?.get?.('content-length')
  if (lenHeader !== null && lenHeader !== undefined) {
    const declared = Number(lenHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel?.().catch(() => undefined)
      throw new Error(`External API response exceeded ${maxBytes} byte limit`)
    }
  }
  // Only wrap real streaming responses (keep mock unit-test Responses untouched).
  if (response.body == null || typeof response.body.getReader !== 'function') {
    return response
  }
  const readBytes = (): Promise<Uint8Array> =>
    readBoundedBytes(response, maxBytes).catch((error: unknown) => {
      throw signal?.aborted === true ? signal.reason : error
    })
  const decoder = new TextDecoder()
  Object.defineProperty(response, 'bytes', { value: readBytes, configurable: true })
  Object.defineProperty(response, 'arrayBuffer', {
    value: async () => {
      const bytes = await readBytes()
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    },
    configurable: true
  })
  Object.defineProperty(response, 'text', {
    value: async () => decoder.decode(await readBytes()),
    configurable: true
  })
  Object.defineProperty(response, 'json', {
    value: async () => JSON.parse(decoder.decode(await readBytes())),
    configurable: true
  })
  return response
}

/** `apiFetch` with another body cap, for reference data files larger than an API answer. */
export function apiFetchUpTo(maxBytes: number): ApiFetch {
  return async (url, init) => {
    const response = await fetchCheckedRedirects(installed ?? globalThis.fetch, url, init)
    return wrapBoundedResponse(response, maxBytes, init?.signal)
  }
}

export const apiFetch = apiFetchUpTo(MAX_API_RESPONSE_BYTES)

const BODY_READS = ['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes'] as const

/**
 * Adapts a Chromium-stack fetch to Node fetch semantics the clients rely on:
 * an aborted request (also mid-body) rejects with `signal.reason` (e.g. the
 * TimeoutError a retry keys on) rather than a bare AbortError, and no
 * default-session cookies go to or come from third-party API hosts.
 */
export function desktopApiFetch(netFetch: ApiFetch): ApiFetch {
  return async (url, init) => {
    const signal = init?.signal
    const reasonIfAborted = (error: unknown): never => {
      throw signal?.aborted === true ? signal.reason : error
    }
    const response = await netFetch(url, { ...init, credentials: 'omit' }).catch(reasonIfAborted)
    for (const method of BODY_READS) {
      const read = response[method].bind(response) as () => Promise<unknown>
      Object.defineProperty(response, method, {
        value: () => read().catch(reasonIfAborted),
        configurable: true
      })
    }
    return response
  }
}
