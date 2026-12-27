import type { ClientRequest, ClientRequestConstructorOptions, IncomingMessage } from 'electron'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

const NULL_BODY_STATUS: ReadonlySet<number> = new Set([204, 205, 304])

function toResponse(incoming: IncomingMessage): Response {
  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item)
  }
  const { statusCode: status, statusMessage: statusText } = incoming
  if (NULL_BODY_STATUS.has(status)) return new Response(null, { status, statusText, headers })
  const stream = Readable.toWeb(incoming as unknown as Readable) as NodeReadableStream
  return new Response(stream as unknown as ReadableStream, { status, statusText, headers })
}

/**
 * `fetch` over Electron's `net.request`, answering a redirect with the 3xx and
 * its `Location` as Node's `redirect: 'manual'` does, so the caller can check
 * the target first. `net.fetch` cannot: its manual mode only fails with
 * "Redirect was cancelled".
 */
export function netRequestFetch(
  request: (options: ClientRequestConstructorOptions) => ClientRequest
): (url: string, init?: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const { method, headers, signal, credentials, body } = new Request(url, init)
    signal.throwIfAborted()
    const bytes = body === null ? undefined : Buffer.from(await new Response(body).arrayBuffer())

    return new Promise((resolve, reject) => {
      const outgoing = request({
        url,
        method,
        headers: Object.fromEntries(headers),
        // 'same-origin' needs a page origin, which the main process has not.
        credentials: credentials === 'same-origin' ? 'omit' : credentials,
        redirect: 'manual'
      })
      signal.addEventListener(
        'abort',
        () => {
          reject(signal.reason)
          outgoing.abort()
        },
        { once: true }
      )
      // `Response` refuses a status above 599 and header text that is not Latin-1.
      // Thrown in an event handler, that would leave the caller waiting.
      const answer = (build: () => Response): void => {
        try {
          resolve(build())
        } catch (error) {
          reject(error)
          outgoing.abort()
        }
      }
      outgoing.on('error', reject)
      outgoing.on('redirect', (status, _method, location) => {
        answer(() => new Response(null, { status, headers: { location } }))
        outgoing.abort()
      })
      outgoing.on('response', (incoming) => answer(() => toResponse(incoming)))
      outgoing.end(bytes)
    })
  }
}
