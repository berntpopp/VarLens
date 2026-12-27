/**
 * `app://varlens/`: the built renderer, served read-only (#745).
 *
 * Under `file://` a script injected into the page could read any local file, so
 * the page has an origin of its own and the packaged app withdraws the extra
 * file privileges (`scripts/configure-fuses.mjs`).
 *
 * The request path is only ever looked up in the list of built files, never
 * joined to a directory: traversal, encoded separators, symlinks and unknown
 * names are all simply not in the list.
 */
import { protocol } from 'electron'
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { buildContentSecurityPolicy } from './csp-header'

const SCHEME = 'app'
const HOST = 'varlens'
export const APP_ORIGIN = `${SCHEME}://${HOST}`
export const APP_DOCUMENT_URL = `${APP_ORIGIN}/index.html`

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2'
}

/** Must run before the app is ready. `codeCache` keeps V8's compiled chunks between starts. */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true }
    }
  ])
}

export function serveAppScheme(rendererDir: string): void {
  protocol.handle(SCHEME, createAppRequestHandler(rendererDir))
}

/** URL path to file. Not `readdir`'s own recursion: that walks into symlinked directories. */
function listFiles(dir: string, urlPath = ''): Map<string, string> {
  const files = new Map<string, string>()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    const url = `${urlPath}/${entry.name}`
    if (entry.isFile()) files.set(url, path)
    else if (entry.isDirectory()) listFiles(path, url).forEach((file, key) => files.set(key, file))
  }
  return files
}

export function createAppRequestHandler(
  rendererDir: string
): (request: Request) => Promise<Response> {
  const files = listFiles(rendererDir)

  return async (request) => {
    if (request.method !== 'GET') return new Response(null, { status: 405 })
    const { host, pathname } = new URL(request.url)
    const path = host === HOST ? files.get(pathname) : undefined
    if (path === undefined) return new Response('Not found', { status: 404 })

    const extension = extname(path)
    const headers = new Headers({
      'Content-Type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff'
    })
    if (extension === '.html') headers.set('Content-Security-Policy', buildContentSecurityPolicy())
    return new Response(await readFile(path), { headers })
  }
}
