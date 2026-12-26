import type { IncomingMessage } from 'node:http'

import { errorForLog, errorStackForLog } from '../../main/ipc/error-for-log'

const REDACTED_QUERY = '?<redacted>'

// Fastify declares `logger.serializers.req` against the raw HTTP request but
// calls it with the FastifyRequest (`request.log.info({ req: request })`), which
// is where `host` and `ip` come from. Accept the fields both shapes carry so the
// serializer satisfies the HTTP/1 `Fastify()` overload and still reads the
// Fastify-only properties when they are present.
export type LoggableRequest = Pick<IncomingMessage, 'method' | 'url' | 'headers'> & {
  host?: string
  ip?: string
  socket?: { remotePort?: number | undefined } | null
}

/** What a driver says about the place of an error. `detail` and `path` stay out: they quote data. */
const ERROR_LOG_FIELDS = ['code', 'syscall', 'schema', 'table', 'column', 'constraint'] as const
const MAX_CAUSES = 3

interface LoggedError {
  type: string
  message: string
  stack: string
  [field: string]: unknown
}

/** The `err` of a log line: message and stack without paths, no data from the row or the file. */
export function serializeErrorForTechnicalLog(error: unknown, depth = 0): LoggedError {
  if (!(error instanceof Error)) {
    return { type: typeof error, message: errorForLog(messageOf(error)), stack: '' }
  }
  const source = error as unknown as Record<string, unknown>
  const out: LoggedError = {
    type: error.name,
    message: errorForLog(error),
    stack: errorStackForLog(error)
  }
  for (const field of ERROR_LOG_FIELDS) {
    if (typeof source[field] === 'string') out[field] = source[field]
  }
  if (source.cause !== undefined && depth < MAX_CAUSES) {
    out.cause = serializeErrorForTechnicalLog(source.cause, depth + 1)
  }
  return out
}

function messageOf(value: unknown): unknown {
  return value !== null && typeof value === 'object' && 'message' in value ? value.message : value
}

export function redactRequestLogUrl(url: string): string {
  const queryIndex = url.indexOf('?')
  return queryIndex === -1 ? url : `${url.slice(0, queryIndex)}${REDACTED_QUERY}`
}

export function serializeRequestForTechnicalLog(request: LoggableRequest): {
  method?: string
  url: string
  version?: string
  host?: string
  remoteAddress?: string
  remotePort?: number
} {
  const acceptVersion = request.headers['accept-version']
  return {
    method: request.method,
    url: redactRequestLogUrl(request.url ?? ''),
    version: Array.isArray(acceptVersion) ? acceptVersion.join(',') : acceptVersion,
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort
  }
}
