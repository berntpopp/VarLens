/**
 * Writes started while another connection holds the write lock (as an import
 * batch or a summary rebuild does) must wait for it, not fail at once with
 * "database is locked". SQLite does not wait when a transaction that has
 * already read turns into a write, so every read-then-write must BEGIN IMMEDIATE.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { openImportSummarySession } from '../../../src/main/database/cohort-summary-case-add'
import { applyAuthWrite } from '../../../src/main/services/auth/auth-writes'
import { executeSqliteWriteTask } from '../../../src/main/storage/sqlite/sqlite-write-dispatch'
import {
  deleteCasesIncrementally,
  openSummaryRemovalForDelete
} from '../../../src/main/workers/delete-operations'
import { prepareStatements } from '../../../src/main/workers/import-pipeline'
import { openWorkerDatabase } from '../../../src/main/workers/worker-db'

const HOLD_MS = 250

/** Another connection: on a message, takes the write lock, writes, holds it, commits. */
const HOLDER = `
const { parentPort, workerData } = require('worker_threads')
const Database = require(workerData.driver)
const db = new Database(workerData.path)
db.pragma('busy_timeout = 10000')
parentPort.on('message', () => {
  db.exec('BEGIN IMMEDIATE')
  db.exec("INSERT INTO cohort_summary_meta(key, value) VALUES('probe', '1') ON CONFLICT(key) DO UPDATE SET value = value + 1")
  parentPort.postMessage('locked')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HOLD_MS})
  db.exec('COMMIT')
})`

describe('writes wait for another connection holding the write lock', () => {
  let dir: string
  let service: DatabaseService
  let holder: Worker
  let caseIds: number[]
  let panelId: number

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-lock-'))
    const path = join(dir, 'lock.db')
    service = new DatabaseService(path)
    service.db.pragma('busy_timeout = 10000')
    caseIds = ['a', 'b', 'c', 'd'].map((name) => service.cases.createCase(name, '/x.vcf', 1))
    for (const caseId of caseIds) {
      service.variants.insertVariantsBatch(caseId, [
        {
          chr: 'chr1',
          pos: caseId,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'G1',
          consequence: 'HIGH',
          gt_num: '0/1',
          gnomad_af: null,
          cadd: null,
          clinvar: null
        }
      ])
    }
    service.cohortSummary.rebuild()
    panelId = service.panels.createPanel({ name: 'p', source: 'manual' }).id
    service.db.exec(
      "INSERT INTO users (username, display_name, password_hash, role) VALUES ('u', 'u', 'h', 'analyst')"
    )
    service.db
      .prepare("INSERT INTO contig_build_review VALUES (?, 'GRCh37', 'GRCh38', 'mismatch', 0)")
      .run(caseIds[2])
    holder = new Worker(HOLDER, {
      eval: true,
      workerData: {
        path,
        driver: createRequire(import.meta.url).resolve('better-sqlite3-multiple-ciphers')
      }
    })
  }, 60_000)

  afterAll(async () => {
    await holder.terminate()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const variantId = (caseId: number): number =>
    service.db.prepare('SELECT id FROM variants WHERE case_id = ?').pluck().get(caseId) as number
  const write =
    (type: string, ...params: unknown[]) =>
    async (): Promise<unknown> =>
      executeSqliteWriteTask(service, { type, params } as never)

  const operations: Array<[string, () => Promise<unknown>]> = [
    ['case metadata save', () => write('case-metadata:upsert', caseIds[0], { sex: 'male' })()],
    [
      'case data info save',
      () => write('case-metadata:upsertDataInfo', caseIds[0], { platform: 'x' })()
    ],
    ['panel duplicate', () => write('panels:duplicate', panelId, 'copy')()],
    [
      'audited per-case edit',
      () =>
        write('annotations:upsertPerCaseWithAudit', caseIds[0], variantId(caseIds[0]), {
          starred: true
        })()
    ],
    [
      'audited global edit',
      () =>
        write(
          'annotations:upsertGlobalWithAudit',
          { chr: 'chr1', pos: 1, ref: 'A', alt: 'G', genome_build: 'GRCh38' },
          { starred: true }
        )()
    ],
    [
      'audited batch edit',
      () =>
        write('annotations:batchUpsertPerCaseWithAudit', caseIds[0], [variantId(caseIds[0])], {
          starred: false
        })()
    ],
    [
      'genome build confirmation',
      () => write('cases:resolveBuildReviews', [{ caseId: caseIds[2], build: 'GRCh38' }])()
    ],
    [
      'role change',
      async () => applyAuthWrite(service.db, { op: 'setRole', username: 'u', role: 'viewer' })
    ],
    [
      'case delete',
      () =>
        deleteCasesIncrementally(service.db, [caseIds[1]], {
          isCancelled: () => false,
          onProgress: () => undefined,
          summary: openSummaryRemovalForDelete(service.db, false)
        })
    ],
    [
      'first import batch of a file',
      async () =>
        prepareStatements(service.db).insertBatch(caseIds[2], [
          { chr: 'chr2', pos: 1, ref: 'A', alt: 'G' }
        ])
    ],
    [
      'import replacing a case',
      async () => {
        const session = openImportSummarySession(service.db, {
          forceRebuild: false,
          rebuild: () => service.cohortSummary.rebuild(),
          onWarning: (message) => {
            throw new Error(message)
          }
        })
        await lock()
        session.replaceCase(caseIds[3], () => service.cases.deleteCase(caseIds[3]))
      }
    ]
  ]

  async function lock(): Promise<void> {
    await new Promise<void>((resolve) => {
      holder.once('message', () => resolve())
      holder.postMessage('hold')
    })
  }

  it('an import connection waits out a long summary rebuild', () => {
    const db = openWorkerDatabase(join(dir, 'lock.db'))
    try {
      // A rebuild is one write transaction: minutes on a genome-sized database.
      expect(db.pragma('busy_timeout', { simple: true })).toBeGreaterThanOrEqual(5 * 60_000)
    } finally {
      db.close()
    }
  })

  it.each(operations)('%s', async (_name, run) => {
    await lock()
    await expect(run().catch((e: Error) => e.cause ?? e)).resolves.not.toBeInstanceOf(Error)
  })
})
