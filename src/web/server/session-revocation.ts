/**
 * Logout for stateless cookie sessions.
 *
 * `@fastify/secure-session` keeps the whole session in the encrypted cookie,
 * so `session.delete()` only clears the browser's copy: a cookie captured
 * before logout would stay valid. Every session therefore carries a random
 * `sid` (set by the auth preHandler), logout records it here, and the
 * preHandler rejects a revoked sid. The SSE hub closes that session's
 * streams at the same moment.
 *
 * Process-local and bounded: entries expire after the longest time a cookie
 * can stay unused (the 4 h max-age) plus margin, and the oldest entries are
 * evicted beyond `maxEntries`. A multi-process deployment would need a shared
 * store; VarLens web runs one process per deployment today.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000
const DEFAULT_MAX_ENTRIES = 50_000
const REVOKED_SESSIONS_FILENAME = 'web-revoked-sessions.json'

export function resolveDefaultRevocationsPath(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const fromEnv = env.VARLENS_REVOKED_SESSIONS_PATH
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return fromEnv.trim()
  }
  const recoveryDir = env.VARLENS_RECOVERY_KEY_DIR
  if (
    typeof recoveryDir === 'string' &&
    recoveryDir.trim() !== '' &&
    isAbsolute(recoveryDir.trim())
  ) {
    return join(recoveryDir.trim(), REVOKED_SESSIONS_FILENAME)
  }
  if (env.VITEST !== undefined || env.NODE_ENV === 'test') {
    return undefined
  }
  return join('/data', REVOKED_SESSIONS_FILENAME)
}

export class SessionRevocations {
  private readonly revoked = new Map<string, number>()
  private readonly storagePath?: string
  private pendingWrite: Promise<void> = Promise.resolve()
  private revision = 0
  private persistedRevision = 0

  constructor(
    private readonly ttlMs = DEFAULT_TTL_MS,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly now: () => number = Date.now,
    storagePath?: string
  ) {
    this.storagePath = storagePath ?? resolveDefaultRevocationsPath()
    this.load()
  }

  private recordInMemory(sid: string): void {
    this.prune()
    this.revoked.delete(sid)
    this.revoked.set(sid, this.now() + this.ttlMs)
    while (this.revoked.size > this.maxEntries) {
      const oldest = this.revoked.keys().next().value
      if (oldest === undefined) break
      this.revoked.delete(oldest)
    }
    this.revision += 1
  }

  revoke(sid: string | undefined): void {
    if (sid === undefined) return
    this.recordInMemory(sid)
    this.save()
  }

  /** Non-blocking fail-closed revocation persistence for HTTP logout handlers. */
  async revokeAsync(sid: string | undefined): Promise<void> {
    if (sid === undefined) return
    this.recordInMemory(sid)
    await this.saveAsync()
  }

  isRevoked(sid: string | undefined): boolean {
    if (sid === undefined) return false
    const expiresAt = this.revoked.get(sid)
    if (expiresAt === undefined) return false
    if (expiresAt <= this.now()) {
      this.revoked.delete(sid)
      return false
    }
    return true
  }

  private prune(): void {
    const now = this.now()
    for (const [sid, expiresAt] of this.revoked) {
      if (expiresAt > now) break
      this.revoked.delete(sid)
    }
  }

  private load(): void {
    if (this.storagePath === undefined || this.storagePath === '') return
    try {
      const raw = readFileSync(this.storagePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const now = this.now()
      for (const [sid, expiresAt] of Object.entries(parsed)) {
        if (typeof expiresAt === 'number' && expiresAt > now) {
          this.revoked.set(sid, expiresAt)
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return
      }
      throw new Error(
        `Failed to load revoked sessions from ${this.storagePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      )
    }
  }

  private save(): void {
    if (this.storagePath === undefined || this.storagePath === '') return
    const dir = dirname(this.storagePath)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    const writingRevision = this.revision
    const data: Record<string, number> = {}
    for (const [sid, expiresAt] of this.revoked) {
      data[sid] = expiresAt
    }
    const tmp = `${this.storagePath}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
      renameSync(tmp, this.storagePath)
      this.persistedRevision = Math.max(this.persistedRevision, writingRevision)
    } catch (err) {
      try {
        if (existsSync(tmp)) rmSync(tmp, { force: true })
      } catch {
        // ignore cleanup error
      }
      throw new Error(
        `Failed to persist revoked sessions to ${this.storagePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      )
    }
  }

  private async saveAsync(): Promise<void> {
    if (this.storagePath === undefined || this.storagePath === '') return
    const storagePath = this.storagePath
    const targetRevision = this.revision
    const run = async (): Promise<void> => {
      if (this.persistedRevision >= targetRevision) return
      const dir = dirname(storagePath)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      while (this.persistedRevision < this.revision) {
        const writingRevision = this.revision
        this.prune()
        const snapshot = JSON.stringify(Object.fromEntries(this.revoked))
        const tmp = `${storagePath}.${randomBytes(4).toString('hex')}.tmp`
        try {
          await writeFile(tmp, snapshot, { mode: 0o600 })
          // If a newer sync revoke() flushed while writeFile was awaiting,
          // drop this stale temp file rather than overwriting storagePath.
          if (this.persistedRevision >= writingRevision) {
            await rm(tmp, { force: true }).catch(() => undefined)
            break
          }
          await rename(tmp, storagePath)
          this.persistedRevision = Math.max(this.persistedRevision, writingRevision)
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => undefined)
          throw new Error(
            `Failed to persist revoked sessions to ${storagePath}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err }
          )
        }
      }
    }
    const chained = this.pendingWrite.then(run, run)
    this.pendingWrite = chained.catch(() => undefined)
    await chained
  }
}

export function newSessionId(): string {
  return randomUUID()
}
