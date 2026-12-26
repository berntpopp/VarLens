import { describe, it, expect, afterEach, vi } from 'vitest'
import { ApiCache } from '../../src/main/services/api/ApiCache'
import {
  apiFetch,
  setApiFetch,
  MAX_API_RESPONSE_BYTES
} from '../../src/main/services/api/http-fetch'
import {
  isValidHostname,
  setUserDomains,
  isUrlSafeForExternal
} from '../../src/shared/utils/url-validation'
import { MyVariantApiClient } from '../../src/main/services/api/MyVariantApiClient'
import { JobRunner } from '../../src/main/services/jobs/JobRunner'
import {
  migratePlaintextToEncryptedOffThread,
  setMigrationWorkerPathForTesting
} from '../../src/main/database/migrate-off-thread'
import { PlaintextMigrationError } from '../../src/main/database/plaintext-migration'

describe('Domain 2 Electron main, IPC & external services regression suite', () => {
  afterEach(() => {
    setApiFetch(null)
    setUserDomains([])
    setMigrationWorkerPathForTesting(undefined)
  })

  it('Finding 12: ApiCache falls back to bounded in-memory cache when SQLite DB is unavailable (Postgres workspace)', () => {
    const cache = new ApiCache(() => {
      throw new Error('No SQLite database open')
    })
    expect(cache.get('vep:1:100:A:G')).toBeNull()
    cache.set('vep:1:100:A:G', '{"ok":true}', 1)
    expect(cache.get('vep:1:100:A:G')?.data).toBe('{"ok":true}')
    expect(cache.getCacheStats().vepCount).toBe(1)
    expect(cache.clearByPrefix('vep:')).toBe(1)
    expect(cache.get('vep:1:100:A:G')).toBeNull()
  })

  it('Finding 16: url-validation rejects IP literals, internal TLDs, credentialed URLs, and wildcard subdomain matching on user domains', () => {
    expect(isValidHostname('127.0.0.1')).toBe(false)
    expect(isValidHostname('169.254.169.254')).toBe(false)
    expect(isValidHostname('printer.local')).toBe(false)
    expect(isValidHostname('service.internal')).toBe(false)
    expect(isValidHostname('custom-portal.example.org')).toBe(true)

    setUserDomains(['example.org'])
    expect(isUrlSafeForExternal('https://example.org/view')).toBe(true)
    // User domains match exact hostname only — subdomains are not wildcarded
    expect(isUrlSafeForExternal('https://evil.example.org/view')).toBe(false)
    // Embedded credentials rejected
    expect(isUrlSafeForExternal('https://user:pass@example.org/view')).toBe(false)
  })

  it('Finding 19a: apiFetch rejects oversized external API responses via Content-Length and streaming body cap', async () => {
    setApiFetch(async () => {
      return new Response('ok', {
        headers: { 'content-length': String(MAX_API_RESPONSE_BYTES + 1) }
      })
    })
    await expect(apiFetch('https://example.org/big')).rejects.toThrow(/exceeded/)

    // Streaming response without Content-Length exceeding cap
    const chunk = new Uint8Array(1024 * 1024)
    let emitted = 0
    setApiFetch(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (emitted >= 22) {
            controller.close()
            return
          }
          emitted += 1
          controller.enqueue(chunk)
        }
      })
      return new Response(stream)
    })
    const res = await apiFetch('https://example.org/stream-big')
    await expect(res.text()).rejects.toThrow(/exceeded/)
  })

  it('Finding 20: MyVariantApiClient.extractScores extracts all 6 prediction scores (used by offline path)', () => {
    const cache = new ApiCache(() => {
      throw new Error('offline')
    })
    const client = new MyVariantApiClient(cache)
    const scores = client.extractScores({
      dbnsfp: {
        revel: { score: [0.85, 0.7] },
        cadd: { phred: 28.4 },
        sift: { score: [0.01], pred: ['D'] },
        polyphen2: { hdiv: { score: [0.5, 0.99], pred: ['B', 'D'] } },
        alphamissense: { score: 0.94, pred: 'P' }
      }
    } as never)
    expect(scores.revel_score).toBe(0.85)
    expect(scores.cadd_phred).toBe(28.4)
    expect(scores.sift_score).toBe(0.01)
    expect(scores.sift_pred).toBe('D')
    expect(scores.polyphen_score).toBe(0.99)
    expect(scores.polyphen_pred).toBe('D')
    expect(scores.alphamissense_score).toBe(0.94)
    expect(scores.alphamissense_pred).toBe('P')
  })

  it('MyVariant: a prediction belongs to the transcript of the score shown with it', () => {
    const client = new MyVariantApiClient(
      new ApiCache(() => {
        throw new Error('offline')
      })
    )

    // One entry per transcript: the worst score is not the first one.
    const scores = client.extractScores({
      dbnsfp: {
        sift: { score: [0.3, 0.01], pred: ['T', 'D'] },
        polyphen2: { hdiv: { score: [0.2, 0.99], pred: ['B', 'D'] } }
      }
    })
    expect([scores.sift_score, scores.sift_pred]).toEqual([0.01, 'D'])
    expect([scores.polyphen_score, scores.polyphen_pred]).toEqual([0.99, 'D'])

    // Lists of different length cannot be matched up.
    const unmatched = client.extractScores({
      dbnsfp: { sift: { score: [0.3, 0.01], pred: ['T'] } }
    })
    expect([unmatched.sift_score, unmatched.sift_pred]).toEqual([0.01, null])
  })

  it('Finding 15: JobRunner.waitForIdle awaits async job teardown after cancel and bounds hung jobs', async () => {
    const runner = new JobRunner()
    let workerExited = false
    const handle = runner.enqueue('import_single', {}, async (ctx) => {
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          setTimeout(() => {
            workerExited = true
            resolve()
          }, 30)
        })
      })
    })
    await runner.cancel(handle.id)
    // cancel() returns immediately after aborting; waitForIdle() waits for worker teardown
    expect(workerExited).toBe(false)
    await runner.waitForIdle(1_000)
    expect(workerExited).toBe(true)

    // Hung job does not block past timeoutMs
    const hung = runner.enqueue('export', {}, () => new Promise<void>(() => {}))
    const start = Date.now()
    await runner.waitForIdle(50)
    expect(Date.now() - start).toBeLessThan(500)
    void runner.cancel(hung.id)
  })

  it('Finding 17: migratePlaintextToEncryptedOffThread rolls back keyStore and propagates typed error when source is missing', async () => {
    const removeKey = vi.fn()
    setMigrationWorkerPathForTesting('/nonexistent/migration-worker.js')
    await expect(
      migratePlaintextToEncryptedOffThread({
        path: '/nonexistent/varlens-missing.db',
        dek: 'a'.repeat(64),
        keyId: 'k-test',
        keyStore: { removeKey }
      })
    ).rejects.toThrow(PlaintextMigrationError)
    expect(removeKey).toHaveBeenCalledWith('k-test')
  })
})
