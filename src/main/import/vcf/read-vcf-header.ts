/**
 * Read a stored case's VCF header lines for the build re-check of the
 * chromosome-name migration. Reads at most `maxBytes` of the file, plain or
 * (b)gzip, and returns the `##` lines found there; a missing, unreadable or
 * non-VCF file gives no lines (no evidence), never an error.
 *
 * Sync for the SQLite migration (it runs in the migration worker); async for
 * the PostgreSQL job, which runs in the web server's event loop.
 */
import { closeSync, openSync, readSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { promisify } from 'node:util'
import { constants, gunzip, gunzipSync } from 'node:zlib'

export const HEADER_READ_MAX_BYTES = 8 * 1024 * 1024
const INITIAL_READ_BYTES = 16 * 1024
const MAX_DECOMPRESSED_HEADER_BYTES = 16 * 1024 * 1024

// A truncated gzip stream (only the head is read) is fine with a sync flush;
// maxOutputLength bounds decompression against gzip bombs while still letting
// small compressed prefixes expand past `maxBytes`.
const gunzipOptions = (maxBytes: number) => ({
  finishFlush: constants.Z_SYNC_FLUSH,
  maxOutputLength: Math.min(Math.max(maxBytes * 16, 512 * 1024), MAX_DECOMPRESSED_HEADER_BYTES)
})
const gunzipAsync = promisify(gunzip)

const isGzip = (raw: Buffer): boolean => raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b

function headerLines(text: string): string[] {
  const all = text.split(/\r?\n/)
  const end = all.findIndex((line) => !line.startsWith('##'))
  // No line after the header was read: the last one may be cut off mid-way.
  return end >= 0 ? all.slice(0, end) : all.slice(0, -1)
}

function hasHeaderEnd(text: string): boolean {
  const all = text.split(/\r?\n/)
  for (let i = 0; i < all.length - 1; i++) {
    if (!all[i].startsWith('##')) return true
  }
  const last = all[all.length - 1]
  return last.length >= 2 && !last.startsWith('##')
}

const hasPath = (filePath: string | null | undefined): filePath is string =>
  filePath !== null && filePath !== undefined && filePath !== ''

export function readVcfHeaderLinesSync(
  filePath: string | null | undefined,
  maxBytes = HEADER_READ_MAX_BYTES
): string[] {
  if (!hasPath(filePath) || maxBytes <= 0) return []
  try {
    const fd = openSync(filePath, 'r')
    try {
      let readLen = Math.min(INITIAL_READ_BYTES, maxBytes)
      while (true) {
        const buffer = Buffer.allocUnsafe(readLen)
        const bytesRead = readSync(fd, buffer, 0, readLen, 0)
        const raw = buffer.subarray(0, bytesRead)
        const text = (isGzip(raw) ? gunzipSync(raw, gunzipOptions(maxBytes)) : raw).toString('utf8')
        if (bytesRead < readLen || readLen >= maxBytes || hasHeaderEnd(text)) {
          return headerLines(text)
        }
        readLen = Math.min(readLen * 4, maxBytes)
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    return []
  }
}

export async function readVcfHeaderLines(
  filePath: string | null | undefined,
  maxBytes = HEADER_READ_MAX_BYTES
): Promise<string[]> {
  if (!hasPath(filePath) || maxBytes <= 0) return []
  try {
    const handle = await open(filePath, 'r')
    try {
      let readLen = Math.min(INITIAL_READ_BYTES, maxBytes)
      while (true) {
        const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(readLen), 0, readLen, 0)
        const raw = buffer.subarray(0, bytesRead)
        const decoded = isGzip(raw) ? await gunzipAsync(raw, gunzipOptions(maxBytes)) : raw
        const text = decoded.toString('utf8')
        if (bytesRead < readLen || readLen >= maxBytes || hasHeaderEnd(text)) {
          return headerLines(text)
        }
        readLen = Math.min(readLen * 4, maxBytes)
      }
    } finally {
      await handle.close()
    }
  } catch {
    return []
  }
}
