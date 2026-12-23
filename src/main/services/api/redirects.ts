/**
 * Redirects of outbound reference API requests (#746).
 *
 * `fetch` follows a 3xx to any address, so a hijacked or misconfigured upstream
 * could point the server at a metadata endpoint or an internal host. Here every
 * hop is checked first: the target must be the host the request was configured
 * with, or one of the public hosts below.
 *
 * That list is also the protection against private addresses: no IP literal, in
 * any notation, is on it. A listed NAME that resolves to a private address is
 * not looked up: a check before the request could not bind the address the
 * request then uses (and behind a proxy the name does not resolve here at all).
 * HTTPS covers it, because an internal service has no certificate for the name.
 */
type SingleFetch = (url: string, init?: RequestInit) => Promise<Response>

const MAX_REDIRECTS = 5
const REDIRECT_STATUS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

export const REFERENCE_HOSTS: ReadonlySet<string> = new Set([
  'alphafold.ebi.ac.uk',
  'clinicaltables.nlm.nih.gov',
  'gnomad.broadinstitute.org',
  'grch37.rest.ensembl.org',
  'myvariant.info',
  'panelapp-aus.org',
  'panelapp.genomicsengland.co.uk',
  'rest.ensembl.org',
  'rest.uniprot.org',
  'spliceai-37-xwkwwwxdwq-uc.a.run.app',
  'spliceai-38-xwkwwwxdwq-uc.a.run.app',
  'string-db.org',
  'www.ebi.ac.uk',
  // HPO, STRchive, Mondo and ClinGen data; GitHub serves release files from its CDN hosts.
  'api.github.com',
  'ftp.clinicalgenome.org',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])
/** STRING serves each release from its own host. */
const STRING_RELEASE_HOST = /^version-\d+-\d+\.string-db\.org$/

function redirectTarget(location: string, current: URL, configured: URL): URL {
  if (!URL.canParse(location, current)) throw new Error('Refused an invalid redirect target')
  const target = new URL(location, current)
  // Some services name themselves with http:// behind their TLS proxy (myvariant.info).
  const internalHttp = configured.protocol === 'http:' && target.host === configured.host
  if (target.protocol === 'http:' && !internalHttp) target.protocol = 'https:'

  const allowed =
    (target.protocol === 'https:' || internalHttp) &&
    target.username === '' &&
    target.password === '' &&
    (target.host === configured.host ||
      REFERENCE_HOSTS.has(target.host) ||
      STRING_RELEASE_HOST.test(target.host))
  // The host only: a path or query can carry a variant.
  if (!allowed) throw new Error(`Refused a redirect to ${target.protocol}//${target.host}`)
  return target
}

/** The next request, by the fetch standard's rules for 301/302/303/307/308. */
function nextInit(init: RequestInit, status: number, hostChanged: boolean): RequestInit {
  const headers = new Headers(init.headers)
  const method = (init.method ?? 'GET').toUpperCase()
  const next: RequestInit = { ...init, headers }
  if (
    ((status === 301 || status === 302) && method === 'POST') ||
    (status === 303 && method !== 'GET' && method !== 'HEAD')
  ) {
    next.method = 'GET'
    delete next.body
    for (const name of [...headers.keys()]) {
      if (name.startsWith('content-')) headers.delete(name)
    }
  }
  if (hostChanged) {
    for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name)
  }
  return next
}

/** `fetchOnce` with redirects followed by hand; it must answer `redirect: 'manual'` with the 3xx. */
export async function fetchCheckedRedirects(
  fetchOnce: SingleFetch,
  url: string,
  init?: RequestInit
): Promise<Response> {
  let current = url
  let request: RequestInit = { ...init, redirect: 'manual' }
  for (let hops = 0; ; hops++) {
    const response = await fetchOnce(current, request)
    if (!REDIRECT_STATUS.has(response?.status)) return response
    const location = response.headers.get('location')
    if (location === null) return response

    await response.body?.cancel().catch(() => undefined)
    if (hops === MAX_REDIRECTS) throw new Error(`Refused more than ${MAX_REDIRECTS} redirects`)
    const from = new URL(current)
    const target = redirectTarget(location, from, new URL(url))
    request = nextInit(request, response.status, target.host !== from.host)
    current = target.href
  }
}
