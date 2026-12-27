/** The renderer's `app://` files: only built files, only GET, correct types (#745). */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAppRequestHandler } from '../../../src/main/security/app-protocol'
import { buildContentSecurityPolicy } from '../../../src/main/security/csp-header'

vi.mock('electron', () => ({ protocol: {} }))

let root: string
let get: (url: string, method?: string) => Promise<Response>

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'app-protocol-'))
  const renderer = join(root, 'renderer')
  mkdirSync(join(renderer, 'assets'), { recursive: true })
  writeFileSync(join(root, 'secret.txt'), 'secret')
  writeFileSync(join(renderer, 'index.html'), '<!doctype html>')
  for (const name of ['a.js', 'a.css', 'a.wasm', 'a.woff2', 'a.unknown']) {
    writeFileSync(join(renderer, 'assets', name), name)
  }
  symlinkSync(join(root, 'secret.txt'), join(renderer, 'link.txt'))
  symlinkSync(root, join(renderer, 'linked'))
  const handle = createAppRequestHandler(renderer)
  // A plain object: `Request` would normalise some of the paths below.
  get = (url, method = 'GET') => handle({ url, method } as Request)
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('app:// request handler', () => {
  it('serves the document with the CSP header', async () => {
    const response = await get('app://varlens/index.html')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('<!doctype html>')
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('content-security-policy')).toBe(buildContentSecurityPolicy())
  })

  it.each([
    ['a.js', 'text/javascript; charset=utf-8'],
    ['a.css', 'text/css; charset=utf-8'],
    ['a.wasm', 'application/wasm'],
    ['a.woff2', 'font/woff2'],
    ['a.unknown', 'application/octet-stream']
  ])('serves %s as %s', async (name, type) => {
    const response = await get(`app://varlens/assets/${name}?v=1#x`)
    expect(await response.text()).toBe(name)
    expect(response.headers.get('content-type')).toBe(type)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it.each([
    '/',
    '/missing.js',
    '/assets',
    '/assets/',
    '//index.html',
    '/../secret.txt',
    '/assets/../../secret.txt',
    '/%2e%2e/secret.txt',
    '/..%2fsecret.txt',
    '/assets%2fa.js',
    '/..%5csecret.txt',
    '/..\\secret.txt',
    '/assets\\a.js',
    '/index.html%00.js',
    '/INDEX.HTML',
    '/link.txt',
    '/linked/secret.txt',
    '/etc/passwd'
  ])('answers 404 for %s', async (path) => {
    const response = await get(`app://varlens${path}`)
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('secret')
  })

  it('answers 404 for another host', async () => {
    expect((await get('app://other/index.html')).status).toBe(404)
    expect((await get('app:///index.html')).status).toBe(404)
  })

  it.each(['POST', 'PUT', 'HEAD', 'DELETE'])('refuses %s', async (method) => {
    expect((await get('app://varlens/index.html', method)).status).toBe(405)
  })
})
