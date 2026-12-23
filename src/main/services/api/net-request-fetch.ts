import type { ClientRequest, ClientRequestConstructorOptions } from 'electron'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

const NULL_BODY_STATUS: ReadonlySet<number> = new Set([204, 205, 304])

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
      outgoing.on('error', reject)
      outgoing.on('redirect', (status, _method, location) => {
        resolve(new Response(null, { status, headers: { location } }))
        outgoing.abort()
      })
      outgoing.on('response', (incoming) => {
        const received = new Headers()
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const item of Array.isArray(value) ? value : [value]) received.append(name, item)
        }
        const status = incoming.statusCode
        const stream = Readable.toWeb(incoming as unknown as Readable) as NodeReadableStream
        resolve(
          new Response(
            NULL_BODY_STATUS.has(status) ? null : (stream as unknown as ReadableStream),
            {
              status,
              statusText: incoming.statusMessage,
              headers: received
            }
          )
        )
      })
      outgoing.end(bytes)
    })
  }
}
