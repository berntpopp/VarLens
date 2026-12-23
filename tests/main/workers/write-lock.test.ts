// @vitest-environment node
/**
 * Bulk workers wait for another job's write lock without going deaf: they
 * read a cancel meanwhile, take the lock once it is free, and never repeat
 * the work itself.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { isImportSessionOpen } from '../../../src/main/database/cohort-summary-case-add'
import { rebuildCohortSummaryCancellable } from '../../../src/main/workers/cancellable-summary-rebuild'
import { deleteCasesIncrementally } from '../../../src/main/workers/delete-operations'
import { runImportSession } from '../../../src/main/workers/import-worker'
import { openWorkerDatabase } from '../../../src/main/workers/worker-db'
import { beginWrite, runWithWriteLock } from '../../../src/main/workers/write-lock'
import type { WorkerMessage } from '../../../src/shared/types/import-worker'

/** Far below the 10-minute lock wait and SQLite's own 5 s busy timeout. */
const PROMPT_MS = 2_000

let dir: string
let path: string
let service: DatabaseService
/** Another job's connection. */
let holder: Database.Database
let worker: Database.Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'varlens-write-lock-'))
  path = join(dir, 'lock.db')
  service = new DatabaseService(path)
  service.cases.createCase('stored', '/x.vcf', 1)
  service.cohortSummary.rebuild()
  holder = new Database(path)
  worker = openWorkerDatabase(path)
})
afterEach(() => {
  if (holder.inTransaction) holder.exec('ROLLBACK')
  for (const db of [holder, worker]) db.close()
  service.close()
  rmSync(dir, { recursive: true, force: true })
})

const lock = (): void => void holder.exec('BEGIN IMMEDIATE')
const after = (ms: number, action: () => void): void => void setTimeout(action, ms)
const caseNames = (): unknown[] =>
  service.database.prepare('SELECT name FROM cases ORDER BY id').pluck().all()

/** `run` cancelled 200 ms into its wait for a lock that is never released. */
async function cancelledWhileLocked<T>(run: (isCancelled: () => boolean) => Promise<T>) {
  let cancelled = false
  lock()
  after(200, () => (cancelled = true))
  const start = Date.now()
  const result = await run(() => cancelled)
  return { result, ms: Date.now() - start }
}

describe('taking the write lock', () => {
  it('waits for the release and then does the work once', async () => {
    lock()
    after(500, () => holder.exec('COMMIT'))
    const work = vi.fn(() => worker.exec("UPDATE cases SET name = 'renamed'"))
    expect((await runWithWriteLock(worker, work)).done).toBe(true)
    expect(work).toHaveBeenCalledTimes(1)
    expect(caseNames()).toEqual(['renamed'])
  })

  it('returns soon after a cancel, with nothing done', async () => {
    const work = vi.fn()
    const { result, ms } = await cancelledWhileLocked((isCancelled) =>
      runWithWriteLock(worker, work, { isCancelled })
    )
    expect(result).toEqual({ done: false })
    expect(ms).toBeLessThan(PROMPT_MS)
    expect(work).not.toHaveBeenCalled()
    expect(worker.inTransaction).toBe(false)
  })

  it('gives up with the busy error at the end of the total wait', async () => {
    lock()
    await expect(beginWrite(worker, { timeoutMs: 300 })).rejects.toMatchObject({
      code: 'SQLITE_BUSY'
    })
  })

  it('does not retry another error, nor the work', async () => {
    worker.exec('BEGIN')
    const exec = vi.spyOn(worker, 'exec')
    await expect(beginWrite(worker)).rejects.toThrow(/within a transaction/)
    expect(exec).toHaveBeenCalledTimes(1)
    exec.mockRestore()
    worker.exec('ROLLBACK')

    const work = vi.fn(() => {
      worker.exec("UPDATE cases SET name = 'half done'")
      throw Object.assign(new Error('from the work'), { code: 'SQLITE_BUSY' })
    })
    await expect(runWithWriteLock(worker, work)).rejects.toThrow('from the work')
    expect(work).toHaveBeenCalledTimes(1)
    expect(caseNames()).toEqual(['stored'])
  })
})

describe('jobs that wait for the lock', () => {
  const importFile = (
    caseName: string,
    isCancelled: () => boolean,
    onMessage: (message: WorkerMessage) => void = () => undefined
  ): Promise<WorkerMessage> => {
    const filePath = join(dir, 'file.json')
    const variants = Array.from({ length: 50 }, (_, i) => ({
      chr: 'chr1',
      pos: 1_000 + i,
      ref: 'A',
      alt: 'C',
      gene_symbol: `GENE${i}`
    }))
    writeFileSync(filePath, JSON.stringify({ variants }))
    return new Promise((resolve, reject) => {
      const postMessage = (message: WorkerMessage): void => {
        onMessage(message)
        if (message.type === 'complete' || message.type === 'error') resolve(message)
      }
      const file = { filePath, caseName, isDuplicate: false, fallbackGenomeBuild: 'GRCh38' }
      runImportSession(
        {
          type: 'start',
          dbPath: path,
          throttleMs: 0,
          batchSize: 10,
          files: [{ ...file, duplicateStrategy: 'skip' }]
        },
        { postMessage },
        isCancelled
      ).catch(reject)
    })
  }

  it('an import cancelled at its start leaves the database alone', async () => {
    const { result, ms } = await cancelledWhileLocked((isCancelled) =>
      importFile('new', isCancelled)
    )
    expect(ms).toBeLessThan(PROMPT_MS)
    expect(result).toMatchObject({
      type: 'complete',
      results: { cancelled: true, skipped: 0, details: [{ caseName: 'new', status: 'cancelled' }] }
    })
    expect(caseNames()).toEqual(['stored'])
  })

  it('an import continues when the lock is released, at the start and between batches', async () => {
    lock()
    after(400, () => holder.exec('COMMIT'))
    let held = false
    const result = await importFile(
      'new',
      () => false,
      (message) => {
        if (held || message.type !== 'progress' || message.variantCount < 10) return
        held = true
        lock()
        after(400, () => holder.exec('COMMIT'))
      }
    )
    expect(result).toMatchObject({ type: 'complete', results: { succeeded: 1, failed: 0 } })
    expect(
      service.database.prepare("SELECT variant_count FROM cases WHERE name = 'new'").pluck().get()
    ).toBe(50)
  })

  it('an import cancelled mid-file under a lock ends, and the next one removes the rest', async () => {
    // Cases enough that a one-file import is small: it keeps its indexes and triggers.
    for (let i = 0; i < 20; i++) service.cases.createCase(`more ${i}`, '/x.vcf', 1)
    let cancelled = false
    const start = Date.now()
    const result = await importFile(
      'cut off',
      () => cancelled,
      (message) => {
        if (message.type !== 'progress' || message.variantCount < 10 || holder.inTransaction) return
        lock()
        after(200, () => (cancelled = true))
      }
    )
    expect(result).toMatchObject({ results: { cancelled: true, skipped: 0, failed: 0 } })
    expect(Date.now() - start).toBeLessThan(9_000)
    const status = service.database.prepare(
      "SELECT import_status FROM cases WHERE name = 'cut off'"
    )
    expect(status.pluck().get()).toBe('provisional') // hidden from every reader

    holder.exec('COMMIT')
    await importFile('next', () => false)
    expect(caseNames()).not.toContain('cut off')
    expect(caseNames()).toContain('next')
    expect(
      service.database
        .prepare('SELECT COUNT(*) FROM variants WHERE case_id NOT IN (SELECT id FROM cases)')
        .pluck()
        .get()
    ).toBe(0)
  }, 20_000)

  it('a cancelled import tidies up completely when the lock is free, however long it takes', async () => {
    for (let i = 0; i < 20; i++) service.cases.createCase(`more ${i}`, '/x.vcf', 1)
    let cancelled = false
    let clock = Date.now()
    const now = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => (cancelled ? (clock += 4_000) : clock))
    try {
      await importFile(
        'cut off',
        () => cancelled,
        (message) => {
          if (message.type === 'progress' && message.variantCount >= 10) cancelled = true
        }
      )
    } finally {
      now.mockRestore()
    }
    expect(caseNames()).not.toContain('cut off')
    expect(isImportSessionOpen(service.database)).toBe(false)
    expect(service.cohortSummary.getStatus().is_stale).toBe(false)
  })

  it('a delete and a summary rebuild stop at a cancel', async () => {
    const id = service.database.prepare('SELECT id FROM cases').pluck().get() as number
    const removed = await cancelledWhileLocked((isCancelled) =>
      deleteCasesIncrementally(worker, [id], { isCancelled, onProgress: () => undefined })
    )
    expect(removed.result).toEqual({ deleted: 0, cancelled: true })
    holder.exec('ROLLBACK')
    const rebuilt = await cancelledWhileLocked((isCancelled) =>
      rebuildCohortSummaryCancellable(worker, isCancelled)
    )
    expect(rebuilt.result).toBe('cancelled')
    expect(Math.max(removed.ms, rebuilt.ms)).toBeLessThan(PROMPT_MS)
    expect(caseNames()).toEqual(['stored'])
  })
})
