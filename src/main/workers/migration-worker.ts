/**
 * Worker thread that brings a SQLite database to the current schema
 * (initializeSchema + runMigrations), encrypts a plaintext one or changes the
 * password off the Electron main thread (audit 05, M-6 follow-up).
 *
 * The main process awaits this worker before it opens a session, and then does
 * not open the file itself. During startup the
 * IPC startup gate stays closed meanwhile, so the boot splash keeps painting
 * while a long migration (index builds, table rewrites) runs here.
 */
import { closeSync, openSync } from 'node:fs'
import { parentPort } from 'worker_threads'
import Database from 'better-sqlite3-multiple-ciphers'
import { initializeSchema } from '../database/schema'
import { runMigrations } from '../database/migrations'
import { applyConnectionPragmas } from '../database/connection-pragmas'
import { assertNotHexLiteralKey } from '../database/sqlcipher-key-guard'
import {
  migratePlaintextToEncrypted,
  PlaintextMigrationError
} from '../database/plaintext-migration'
import { openingError } from '../database/opening-error'
import { prepareRekey, removeRekeyLeftovers } from '../database/rekeyed-copy'
import { encodeWorkerError } from '../database/worker-error-codec'
import type {
  MigrationWorkerRequest,
  MigrationWorkerResponse,
  RekeyDecision
} from './migration-worker-protocol'

if (!parentPort) throw new Error('Must be run as worker thread')

const port = parentPort

function failure(error: unknown): Extract<MigrationWorkerResponse, { type: 'error' }> {
  return { type: 'error', error: error instanceof Error ? error.message : String(error) }
}

/** False when something is there already, which is never overwritten. */
function createEmpty(path: string): boolean {
  try {
    closeSync(openSync(path, 'wx', 0o644))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

port.once('message', (msg: MigrationWorkerRequest) => {
  if (msg.kind === 'rekey') {
    try {
      const prepared = prepareRekey(msg)
      port.once('message', (decision: RekeyDecision) => {
        try {
          prepared[decision]()
          port.postMessage({ type: 'rekeyed' } satisfies MigrationWorkerResponse)
        } catch (error) {
          port.postMessage(failure(error))
        }
      })
      port.postMessage({ type: 'rekey-prepared' } satisfies MigrationWorkerResponse)
    } catch (error) {
      port.postMessage(failure(error))
    }
    return
  }

  if (msg.kind === 'encrypt-plaintext') {
    let response: MigrationWorkerResponse
    try {
      // Key registry mutations stay on the main thread (caller calls removeKey on error).
      const result = migratePlaintextToEncrypted({
        path: msg.dbPath,
        dek: msg.dek,
        keyId: msg.keyId,
        keyStore: { removeKey: () => undefined }
      })
      response = { type: 'encrypted', backupPath: result.backupPath }
    } catch (error) {
      if (error instanceof PlaintextMigrationError) {
        response = { type: 'error', error: error.message, reason: error.reason }
      } else {
        response = failure(error)
      }
    }
    port.postMessage(response)
    return
  }

  let response: MigrationWorkerResponse
  const started = Date.now()
  let db: Database.Database | null = null
  let created = false
  try {
    if (msg.encryptionKey !== undefined && msg.encryptionKey !== '') {
      assertNotHexLiteralKey(msg.encryptionKey)
    }
    created = msg.mayCreate === true && createEmpty(msg.dbPath)
    db = new Database(msg.dbPath, { fileMustExist: true })
    applyConnectionPragmas(db, msg.encryptionKey)
    const fromVersion = db.pragma('user_version', { simple: true }) as number
    initializeSchema(db)
    runMigrations(db)
    const toVersion = db.pragma('user_version', { simple: true }) as number
    // It opens, so what an interrupted password change left is garbage.
    removeRekeyLeftovers(msg.dbPath)
    response = { type: 'done', fromVersion, toVersion, elapsedMs: Date.now() - started, created }
  } catch (error) {
    response = { ...failure(error), cause: encodeWorkerError(openingError(error, msg)), created }
  } finally {
    try {
      db?.close()
    } catch (e) {
      console.warn(
        '[migration-worker] Failed to close database:',
        e instanceof Error ? e.message : String(e)
      )
    }
  }
  port.postMessage(response)
})
