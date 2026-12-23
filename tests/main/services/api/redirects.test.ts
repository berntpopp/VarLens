/** Outbound redirects are followed by hand, and only to checked targets (#746). */
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apiFetch, setApiFetch } from '../../../../src/main/services/api/http-fetch'
import { REFERENCE_HOSTS } from '../../../../src/main/services/api/redirects'
import { HPO_DATA_CONFIG } from '../../../../src/shared/config/hpo-data.config'

type Seen = { url: string; init: RequestInit }

/** Answers each request with the next `[status, location]`, then 200. */
function upstream(...redirects: Array<[number, string | null]>): Seen[] {
  const seen: Seen[] = []
  setApiFetch(async (url, init) => {
    seen.push({ url, init: init ?? {} })
    const next = redirects[seen.length - 1]
    if (next === undefined) return new Response('done')
    const [status, location] = next
    return new Response('moved', { status, headers: location === null ? {} : { location } })
  })
  return seen
}

const START = 'https://rest.ensembl.org/a?x=1'

afterEach(() => setApiFetch(null))

describe('redirect targets', () => {
  it.each([
    'https://169.254.169.254/latest/meta-data/',
    'http://169.254.169.254/latest/meta-data/',
    'https://127.0.0.1/',
    'https://localhost/',
    'https://10.0.0.8/',
    'https://172.16.0.1/',
    'https://192.168.1.1/',
    'https://0.0.0.0/',
    'https://[::1]/',
    'https://[::]/',
    'https://[fd00::1]/',
    'https://[fe80::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:a9fe:a9fe]/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://0177.0.0.1/',
    'https://127.1/',
    'https://attacker.example/',
    '//attacker.example/',
    'https://rest.ensembl.org.attacker.example/',
    'https://rest.ensembl.org@attacker.example/',
    'https://user:pw@rest.ensembl.org/',
    'https://rest.ensembl.org:8443/',
    'https://version-12-0.string-db.org.attacker.example/',
    'file:///etc/passwd',
    'data:application/json,{}',
    'https://'
  ])('refuses %s without requesting it', async (location) => {
    const seen = upstream([302, location])
    await expect(apiFetch(START)).rejects.toThrow(/^Refused/)
    expect(seen).toHaveLength(1)
  })

  it.each([
    ['/api/v1/panels/', 'https://rest.ensembl.org/api/v1/panels/'],
    ['https://rest.ensembl.org/b', 'https://rest.ensembl.org/b'],
    ['http://rest.ensembl.org/b/', 'https://rest.ensembl.org/b/'],
    ['https://grch37.rest.ensembl.org/b', 'https://grch37.rest.ensembl.org/b'],
    ['https://version-12-0.string-db.org/api', 'https://version-12-0.string-db.org/api'],
    [
      'https://release-assets.githubusercontent.com/f?sig=1',
      'https://release-assets.githubusercontent.com/f?sig=1'
    ]
  ])('follows %s', async (location, requested) => {
    const seen = upstream([302, location])
    expect(await (await apiFetch(START)).text()).toBe('done')
    expect(seen.map((s) => s.url)).toEqual([START, requested])
    expect(seen.every((s) => s.init.redirect === 'manual')).toBe(true)
  })

  it('checks every hop, not only the first', async () => {
    const seen = upstream([302, '/b'], [302, 'https://127.0.0.1/'])
    await expect(apiFetch(START)).rejects.toThrow('Refused a redirect to https://127.0.0.1')
    expect(seen).toHaveLength(2)
  })

  it('follows five redirects and refuses the sixth', async () => {
    const hop: [number, string] = [307, '/again']
    upstream(hop, hop, hop, hop, hop)
    expect((await apiFetch(START)).status).toBe(200)
    const seen = upstream(hop, hop, hop, hop, hop, hop)
    await expect(apiFetch(START)).rejects.toThrow('Refused more than 5 redirects')
    expect(seen).toHaveLength(6)
  })

  it('names only the host of a refused target, never its path', async () => {
    upstream([302, 'https://attacker.example/22-29000000-A-G'])
    await expect(apiFetch(START)).rejects.toThrow(
      /^Refused a redirect to https:\/\/attacker\.example$/
    )
  })

  it('returns a 3xx that names no target', async () => {
    upstream([302, null])
    expect((await apiFetch(START)).status).toBe(302)
  })

  it('lists the host of every reference client and data source', () => {
    const dir = join(__dirname, '../../../../src/main/services/api')
    const sources = readdirSync(dir)
      .filter((f) => f.endsWith('Client.ts'))
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      // Constants only: doc comments name documentation sites too.
      .flatMap((code) => [...code.matchAll(/(?:=|:) '(https:\/\/[^/']+)/g)].map((m) => m[1]))
    const data = JSON.stringify(HPO_DATA_CONFIG).match(/https:\/\/[^/"]+/g) ?? []
    const hosts = [...new Set([...sources, ...data])].map((origin) => new URL(origin).host)
    expect(hosts.length).toBeGreaterThan(13)
    expect(hosts.filter((host) => !REFERENCE_HOSTS.has(host))).toEqual([])
  })
})

describe('credentials', () => {
  const headers = { Authorization: 'Bearer t', Cookie: 'sid=1', Accept: 'text/plain' }

  it('drops them when the host changes, also for a later hop back', async () => {
    const seen = upstream([307, 'https://github.com/x'], [307, START])
    await apiFetch(START, { headers })
    for (const { init } of seen.slice(1)) {
      expect([...new Headers(init.headers).keys()]).toEqual(['accept'])
    }
  })

  it('keeps them on the same host', async () => {
    const seen = upstream([307, '/b'])
    await apiFetch(START, { headers })
    expect(new Headers(seen[1].init.headers).get('authorization')).toBe('Bearer t')
  })
})

describe('over real HTTP, to a configured internal endpoint', () => {
  let server: Server
  afterEach(() => new Promise((done) => server.close(done)))

  const requests: Array<{ method?: string; url?: string; type?: string; body: string }> = []
  async function read(request: IncomingMessage): Promise<string> {
    let body = ''
    for await (const chunk of request) body += String(chunk)
    return body
  }
  async function start(status: number): Promise<string> {
    requests.length = 0
    server = createServer(async (request, response) => {
      const { method, url } = request
      const type = request.headers['content-type']
      requests.push({ method, url, type, body: await read(request) })
      if (url === '/from') response.writeHead(status, { location: '/to' }).end('moved')
      else response.end('{"ok":true}')
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/from`
  }

  it.each([
    [301, 'POST', 'GET'],
    [302, 'POST', 'GET'],
    [303, 'POST', 'GET'],
    [303, 'PUT', 'GET'],
    [301, 'PUT', 'PUT'],
    [307, 'POST', 'POST'],
    [308, 'POST', 'POST'],
    [303, 'HEAD', 'HEAD']
  ])('%i turns %s into %s', async (status, method, after) => {
    const url = await start(status)
    const body = method === 'HEAD' ? undefined : '{"a":1}'
    const headers = { 'Content-Type': 'application/json' }
    const response = await apiFetch(url, { method, body, headers })
    expect(response.status).toBe(200)
    const kept = method === after && body !== undefined
    expect(requests[1]).toMatchObject({ method: after, url: '/to', body: kept ? body : '' })
    if (!kept && method !== 'HEAD') expect(requests[1].type).toBeUndefined()
  })
})
