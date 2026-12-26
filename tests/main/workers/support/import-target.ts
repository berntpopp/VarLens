/**
 * One way to import files and read the stored rows back on both backends, for
 * tests that state a rule once and check it on SQLite and PostgreSQL.
 *
 * SQLite runs the import worker's session code, PostgreSQL the shared batch
 * loop (web and desktop) over a real storage session; only the worker threads
 * are replaced by the same code in-process.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import Database from 'better-sqlite3-multiple-ciphers'
import { Client, Pool } from 'pg'

import { initializeSchema } from '../../../../src/main/database/schema'
import { runMigrations } from '../../../../src/main/database/migrations'
import { expandSampleChoices } from '../../../../src/main/import/batch-utils'
import {
  runSessionBatchImport,
  type SessionBatchFile
} from '../../../../src/main/ipc/handlers/batch-import-session'
import { POSTGRES_MIGRATIONS } from '../../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresImportExecutor } from '../../../../src/main/storage/postgres/PostgresImportExecutor'
import { PostgresStorageSession } from '../../../../src/main/storage/postgres/PostgresStorageSession'
import { runImportSession } from '../../../../src/main/workers/import-worker'
import { defaultDeps, runImport } from '../../../../src/main/workers/postgres-import-worker'
import { deriveCaseName } from '../../../../src/shared/utils/case-name'
import type { BatchResult } from '../../../../src/shared/types/api'
import type { WorkerMessage } from '../../../../src/shared/types/import-worker'

export const RUN_POSTGRES_E2E = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

type Row = Record<string, unknown>

export interface ImportTarget {
  /** Import files (name → content) as one batch; a case is named after its file. */
  batch: (
    files: Record<string, string | Buffer>,
    duplicateStrategy?: 'skip' | 'overwrite',
    /** Samples to import, by file name (default: each file as a whole). */
    samples?: Array<{ file: string; sample: string; caseName: string }>
  ) => Promise<BatchResult['details']>
  /** Query with unqualified table names. */
  query: (sql: string) => Promise<Row[]>
  close: () => Promise<void>
}

export async function openSqliteImportTarget(): Promise<ImportTarget> {
  const dir = mkdtempSync(join(tmpdir(), 'varlens-import-target-'))
  const dbPath = join(dir, 'test.db')
  const db = new Database(dbPath)
  initializeSchema(db)
  runMigrations(db)
  return {
    batch: async (files, duplicateStrategy = 'skip', samples = []) => {
      const messages: WorkerMessage[] = []
      await runImportSession(
        {
          type: 'start',
          dbPath,
          throttleMs: 0,
          files: batchEntries(dir, files, samples).map((entry) => ({
            filePath: entry.inputPath,
            displayName: entry.fileName,
            ...(entry.sample === undefined ? {} : { vcfSelectedSamples: [entry.sample] }),
            caseName: entry.caseName ?? deriveCaseName(entry.fileName),
            isDuplicate: false,
            duplicateStrategy,
            fallbackGenomeBuild: 'GRCh38'
          }))
        },
        { postMessage: (message) => messages.push(message) }
      )
      const complete = messages.find((message) => message.type === 'complete')
      if (complete?.type !== 'complete') throw new Error('The import session did not complete')
      return complete.results.details
    },
    query: async (sql) => db.prepare(sql).all() as Row[],
    close: async () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

export async function openPostgresImportTarget(): Promise<ImportTarget> {
  const dir = mkdtempSync(join(tmpdir(), 'varlens-import-target-'))
  const schema = `varlens_test_import_${randomBytes(6).toString('hex')}`
  const pool = new Pool({ connectionString: PG_URL, max: 4 })
  await pool.query(`CREATE SCHEMA "${schema}"`)
  await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
  const session = new PostgresStorageSession({ config: { url: PG_URL, schema } as never, pool })
  const executor = new PostgresImportExecutor({
    schema,
    clientConfig: { connectionString: PG_URL },
    workerClientFactory: () =>
      ({
        start: (message: never, on: Record<string, (m: unknown) => void>) => {
          // Answered once the import has ended: only then is its import lock released.
          let answer = (): void => undefined
          void runImport(defaultDeps, message, (m) => {
            if (m.type === 'complete') answer = () => on.onComplete(m)
            else if (m.type === 'error') answer = () => on.onError(m)
          }).then(() => answer())
        },
        cancel: () => undefined,
        terminate: async () => undefined
      }) as never
  })
  const reader = new Client({ connectionString: PG_URL, options: `-c search_path=${schema}` })
  await reader.connect()
  return {
    batch: async (files, duplicateStrategy = 'skip', samples = []) => {
      const result = await runSessionBatchImport({
        files: batchEntries(dir, files, samples),
        duplicateStrategy,
        fallbackGenomeBuild: 'GRCh38',
        session: {
          capabilities: session.capabilities,
          listCases: () => session.listCases(),
          getWriteExecutor: () => session.getWriteExecutor(),
          getImportExecutor: () => executor
        } as never,
        callbacks: {},
        signal: new AbortController().signal,
        concurrency: 1
      })
      return result.details
    },
    query: async (sql) => (await reader.query(sql)).rows as Row[],
    close: async () => {
      await reader.end()
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await pool.end()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function batchEntries(
  dir: string,
  files: Record<string, string | Buffer>,
  samples: Array<{ file: string; sample: string; caseName: string }>
): Array<SessionBatchFile> {
  return expandSampleChoices(
    writeFiles(dir, files).map((path) => ({
      inputPath: path,
      storedPath: path,
      fileName: basename(path)
    })),
    samples.map(({ file, ...choice }) => ({ ...choice, filePath: join(dir, file) }))
  )
}

function writeFiles(dir: string, files: Record<string, string | Buffer>): string[] {
  return Object.entries(files).map(([name, content]) => {
    const path = join(dir, name)
    writeFileSync(path, content)
    return path
  })
}
