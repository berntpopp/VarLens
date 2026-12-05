import { ALLOWED_DOMAINS } from '../config/allowed-domains'

/** User-configured additional domains */
let userDomains: string[] = []

const INTERNAL_TLDS = new Set(['local', 'localhost', 'internal', 'lan', 'home', 'arpa'])

/**
 * Validate that a string is a proper public hostname (at least two labels,
 * not a numeric IP literal or reserved local/internal TLD).
 */
export function isValidHostname(h: string): boolean {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(h)) {
    return false
  }
  const labels = h.toLowerCase().split('.')
  // Reject IPv4 literals (all-numeric labels) and local/internal TLDs.
  if (labels.every((label) => /^\d+$/.test(label))) return false
  if (INTERNAL_TLDS.has(labels[labels.length - 1])) return false
  return true
}

/**
 * Set user-configured additional domains.
 * Invalid hostnames (bare TLDs, IP literals, internal TLDs, malformed) are filtered out.
 */
export function setUserDomains(domains: string[]): void {
  userDomains = (Array.isArray(domains) ? domains : [])
    .slice(0, 100)
    .filter(isValidHostname)
    .map((d) => d.toLowerCase())
}

/** Options controlling whether renderer-added user domains are consulted. */
export interface DomainAllowedOptions {
  /**
   * Whether user-configured domains (`shell:updateUserDomains`) count as
   * allowed, in addition to the built-in `ALLOWED_DOMAINS`. Defaults to
   * `true`. Callers that gate a sink a compromised renderer could otherwise
   * escalate through (`setWindowOpenHandler`) must pass `false` — user
   * domains are meant for `shell.openExternal` only.
   */
  includeUserDomains?: boolean
}

/**
 * Check if a hostname matches an allowed domain.
 * Built-in domains use dot-boundary subdomain matching; user-configured domains
 * require exact hostname match so a renderer cannot wildcard an entire public suffix.
 */
export function isDomainAllowed(hostname: string, opts?: DomainAllowedOptions): boolean {
  const normalized = hostname.toLowerCase()
  if (
    ALLOWED_DOMAINS.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`))
  ) {
    return true
  }
  if (opts?.includeUserDomains !== false) {
    return userDomains.includes(normalized)
  }
  return false
}

/**
 * Check if a URL is safe to open externally.
 * Requires HTTPS protocol, no embedded credentials, and an allowed domain.
 */
export function isUrlSafeForExternal(url: string, opts?: DomainAllowedOptions): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    return isDomainAllowed(parsed.hostname, opts)
  } catch {
    return false
  }
}
