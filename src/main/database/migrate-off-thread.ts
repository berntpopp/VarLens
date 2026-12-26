/**
 * Run the SQLite schema/migration pass in `migration-worker.js` and wait for
 * it, so the main thread neither migrates nor opens the database.
 *
 * The file may be on a network drive that does not answer, where main must not
 * touch it at all. Only without a worker (tests without a bundle, ':memory:') this
 * resolves with `ran: false` and no error: the DatabaseService then does it itself.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { DRIVE_LIMIT_MS, onDrive } from '../services/drive/drive-files'
import { keepAsStuck } from '../services/drive/stuck-threads'
import { mainLogger } from '../services/MainLogger'
import type {
  MigrationWorkerRequest,
  MigrationWorkerResponse,
  RekeyDecision
} from '../workers/migration-worker-protocol'
import {
  migratePlaintextToEncrypted,
  PlaintextMigrationError,
  type MigratePlaintextToEncryptedParams,
  type MigratePlaintextToEncryptedResult
} from './plaintext-migration'
import { FileNotOpenedError } from './opening-error'
import { prepareRekey, type RekeyedCopyParams } from './rekeyed-copy'
import { decodeWorkerError } from './worker-error-codec'

export interface OffThreadMigrationResult {
  ran: boolean
  fromVersion?: number
  toVersion?: number
  elapsedMs?: number
  /** The file was not there before. */
  created?: boolean
  /** Why the database cannot be opened. */
  error?: Error
}

let workerPathOverride: string | undefined

/** Test hook: point at a bundled worker (undefined restores the default). */
export function setMigrationWorkerPathForTesting(path: string | undefined): void {
  workerPathOverride = path
}

/** Its drive may never answer, and nobody can end it then. */
function startWorker(workerPath: string): Worker {
  const worker = new Worker(workerPath)
  worker.once('exit', keepAsStuck())
  return worker
}

export function migrateSqliteOffThread(
  dbPath: string,
  encryptionKey?: string,
  mayCreate = false
): Promise<OffThreadMigrationResult> {
  const workerPath = workerPathOverride ?? resolve(__dirname, 'migration-worker.js')
  if (dbPath === ':memory:' || dbPath === '') return Promise.resolve({ ran: false })
  if (!existsSync(workerPath)) {
    const isMissing = !existsSync(dbPath)
    const error = isMissing && !mayCreate ? new FileNotOpenedError() : undefined
    return Promise.resolve({ ran: false, created: isMissing, error })
  }

  return new Promise((done) => {
    const worker = startWorker(workerPath)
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
        finish({
          ran: false,
          created: msg.created,
          error: msg.cause !== undefined ? decodeWorkerError(msg.cause) : new Error(msg.error)
        })
      } else {
        finish({
          ran: false,
          error: new Error(`Unexpected migration worker response: ${msg.type}`)
        })
      }
    })
    worker.once('error', (error: Error) => finish({ ran: false, error }))
    worker.once('exit', (code) =>
      finish({ ran: false, error: new Error(`migration worker exited with code ${code}`) })
    )
    worker.postMessage({ dbPath, encryptionKey, mayCreate } satisfies MigrationWorkerRequest)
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
    const worker = startWorker(workerPath)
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
 * Changes the password of a database that nobody has open, in `migration-worker.js`, or
 * in-process in unit tests without the bundle. `beforeSwap` may veto after the long part.
 * Until then the database is untouched when this rejects.
 */
export async function rekeyOffThread(
  params: RekeyedCopyParams,
  beforeSwap: () => void
): Promise<void> {
  const workerPath = workerPathOverride ?? resolve(__dirname, 'migration-worker.js')
  if (!existsSync(workerPath)) {
    await Promise.resolve()
    const prepared = prepareRekey(params)
    try {
      beforeSwap()
    } catch (error) {
      prepared.discard()
      throw error
    }
    prepared.swap()
    return
  }

  // After an earlier removal of leftovers that hung: it would take away the new copy.
  await onDrive({ task: 'hasFile', limitMs: DRIVE_LIMIT_MS }, params.dbPath)
  const worker = startWorker(workerPath)
  let veto: unknown = null
  try {
    await new Promise<void>((done, fail) => {
      worker.on('message', (msg: MigrationWorkerResponse) => {
        if (msg.type === 'rekey-prepared') {
          let decision: RekeyDecision = 'swap'
          try {
            beforeSwap()
          } catch (error) {
            veto = error
            decision = 'discard'
          }
          worker.postMessage(decision)
        } else if (msg.type === 'rekeyed') done()
        else fail(new Error(msg.type === 'error' ? msg.error : `Unexpected response: ${msg.type}`))
      })
      worker.once('error', fail)
      worker.once('exit', (code) => fail(new Error(`The worker exited with code ${code}`)))
      worker.postMessage({ kind: 'rekey', ...params } satisfies MigrationWorkerRequest)
    })
  } catch (error) {
    await worker.terminate()
    // A worker that was killed could not clean up. Best effort: the next open does it too.
    await onDrive({ task: 'removeRekeyLeftovers', limitMs: DRIVE_LIMIT_MS }, params.dbPath).catch(
      () => undefined
    )
    throw error
  }
  await worker.terminate()
  if (veto !== null) throw veto
}
