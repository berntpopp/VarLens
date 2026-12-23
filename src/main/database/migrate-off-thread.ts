/**
 * Run the SQLite schema/migration pass in `migration-worker.js` and wait for
 * it, so the main thread only ever opens an already-current database.
 *
 * Best-effort by design: when the worker is unavailable (tests without a
 * bundled worker, ':memory:') or fails (wrong key, corrupt file), this
 * resolves with `ran: false` and the caller's normal DatabaseService
 * construction runs the migrations on main and raises the canonical error
 * (e.g. WrongPasswordError) exactly as before.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { mainLogger } from '../services/MainLogger'
import type {
  MigrationWorkerRequest,
  MigrationWorkerResponse
} from '../workers/migration-worker-protocol'
import {
  migratePlaintextToEncrypted,
  PlaintextMigrationError,
  type MigratePlaintextToEncryptedParams,
  type MigratePlaintextToEncryptedResult
} from './plaintext-migration'
import { buildRekeyedCopy, type RekeyedCopyParams } from './rekeyed-copy'

export interface OffThreadMigrationResult {
  ran: boolean
  fromVersion?: number
  toVersion?: number
  elapsedMs?: number
  error?: string
}

let workerPathOverride: string | undefined

/** Test hook: point at a bundled worker (undefined restores the default). */
export function setMigrationWorkerPathForTesting(path: string | undefined): void {
  workerPathOverride = path
}

export function migrateSqliteOffThread(
  dbPath: string,
  encryptionKey?: string
): Promise<OffThreadMigrationResult> {
  const workerPath = workerPathOverride ?? resolve(__dirname, 'migration-worker.js')
  if (dbPath === ':memory:' || dbPath === '' || !existsSync(workerPath)) {
    return Promise.resolve({ ran: false })
  }

  return new Promise((done) => {
    const worker = new Worker(workerPath)
    let settled = false
    const finish = (result: OffThreadMigrationResult): void => {
      if (settled) return
      settled = true
      done(result)
      worker.terminate().catch(() => undefined)
    }

    worker.once('message', (msg: MigrationWorkerResponse) => {
      if (msg.type === 'done') {
        if (msg.toVersion !== msg.fromVersion) {
          mainLogger.info(
            `Migrated database v${msg.fromVersion} → v${msg.toVersion} off the main thread in ${msg.elapsedMs} ms`,
            'database-startup'
          )
        }
        finish({ ran: true, ...msg })
      } else if (msg.type === 'error') {
        finish({ ran: false, error: msg.error })
      } else {
        finish({ ran: false, error: `Unexpected migration worker response: ${msg.type}` })
      }
    })
    worker.once('error', (error: Error) => finish({ ran: false, error: error.message }))
    worker.once('exit', (code) =>
      finish({ ran: false, error: `migration worker exited with code ${code}` })
    )
    worker.postMessage({ dbPath, encryptionKey } satisfies MigrationWorkerRequest)
  })
}

/**
 * Run the plaintext -> encrypted SQLite migration off the main thread via
 * `migration-worker.js` when the bundled worker is present. Falls back to
 * in-process execution in unit tests where the worker bundle does not exist.
 *
 * Key-store rollback (`removeKey`) always runs on the main thread when the
 * worker reports an error or exits abnormally.
 */
export function migratePlaintextToEncryptedOffThread(
  params: MigratePlaintextToEncryptedParams
): Promise<MigratePlaintextToEncryptedResult> {
  const workerPath = workerPathOverride ?? resolve(__dirname, 'migration-worker.js')
  if (!existsSync(workerPath)) {
    return Promise.resolve().then(() => migratePlaintextToEncrypted(params))
  }

  return new Promise((resolveResult, rejectResult) => {
    const worker = new Worker(workerPath)
    let settled = false
    const settleSuccess = (result: MigratePlaintextToEncryptedResult): void => {
      if (settled) return
      settled = true
      resolveResult(result)
      worker.terminate().catch(() => undefined)
    }
    const settleFailure = (error: Error): void => {
      if (settled) return
      settled = true
      params.keyStore.removeKey(params.keyId)
      rejectResult(error)
      worker.terminate().catch(() => undefined)
    }

    worker.once('message', (msg: MigrationWorkerResponse) => {
      if (msg.type === 'encrypted') {
        settleSuccess({ backupPath: msg.backupPath })
      } else if (msg.type === 'error') {
        settleFailure(
          msg.reason !== undefined
            ? new PlaintextMigrationError(msg.error, msg.reason)
            : new Error(msg.error)
        )
      } else {
        settleFailure(new Error(`Unexpected migration worker response: ${msg.type}`))
      }
    })
    worker.once('error', (error: Error) => settleFailure(error))
    worker.once('exit', (code) =>
      settleFailure(new Error(`encryption migration worker exited with code ${code}`))
    )
    worker.postMessage({
      kind: 'encrypt-plaintext',
      dbPath: params.path,
      dek: params.dek,
      keyId: params.keyId
    } satisfies MigrationWorkerRequest)
  })
}

/**
 * Build the re-keyed copy for a password change in `migration-worker.js`, or
 * in-process in unit tests without the bundle. Rejects when the worker fails
 * or dies; the database itself is untouched either way.
 */
export function buildRekeyedCopyOffThread(params: RekeyedCopyParams): Promise<void> {
  const workerPath = workerPathOverride ?? resolve(__dirname, 'migration-worker.js')
  if (!existsSync(workerPath)) {
    return Promise.resolve().then(() => void buildRekeyedCopy(params))
  }

  const worker = new Worker(workerPath)
  return new Promise<void>((done, fail) => {
    worker.once('message', (msg: MigrationWorkerResponse) => {
      if (msg.type === 'rekeyed-copy') done()
      else fail(new Error(msg.type === 'error' ? msg.error : `Unexpected response: ${msg.type}`))
    })
    worker.once('error', fail)
    worker.once('exit', (code) => fail(new Error(`The worker exited with code ${code}`)))
    worker.postMessage({ kind: 'rekeyed-copy', ...params } satisfies MigrationWorkerRequest)
  }).finally(() => worker.terminate())
}
