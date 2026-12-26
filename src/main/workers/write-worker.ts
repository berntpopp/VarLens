/**
 * Single SQLite writer thread.
 *
 * Every user-initiated write on a SQLite database (`StorageWriteTask`: tags,
 * annotations, comments, panels, presets, gene lists, case metadata, …) is
 * executed here, one task at a time, on this worker's own connection. The
 * Electron main thread only posts the task and awaits the reply, so a write
 * that has to wait for an import/delete worker's lock (`busy_timeout`) waits
 * here instead of freezing the app (audit 05, M-4).
 *
 * Bulk jobs (import, delete, summary rebuild) still use their own dedicated
 * workers; SQLite serialises them against this writer through its file lock.
 */
import { parentPort, workerData } from 'worker_threads'
import Database from 'better-sqlite3-multiple-ciphers'
import { DATABASE_CONFIG } from '../../shared/config'
import { createRepositories } from '../database/createRepositories'
import { assertNotHexLiteralKey } from '../database/sqlcipher-key-guard'
import { runSessionWrite } from '../database/session-writes'
import { encodeWorkerError } from '../database/worker-error-codec'
import { executeSqliteWriteTask } from '../storage/sqlite/sqlite-write-dispatch'
import { applyAuthWrite } from '../services/auth/auth-writes'
import { mayBegin } from '../services/drive/change-gate'
import { runWithRequestContext } from '../security/request-context'
import {
  isCommitGated,
  type WriteWorkerData,
  type WriteWorkerRequest,
  type WriteWorkerResponse
} from './write-worker-protocol'

/**
 * Off the main thread a lock wait is harmless, so the writer waits much
 * longer than the main connection would before giving up with SQLITE_BUSY —
 * long enough to outlast an import's FTS/summary rebuild phase.
 */
export const WRITE_WORKER_BUSY_TIMEOUT_MS = 60_000

if (!parentPort) throw new Error('Must be run as worker thread')

const port = parentPort
const { dbPath, encryptionKey, gate } = workerData as WriteWorkerData

if (encryptionKey !== undefined && encryptionKey !== '') {
  assertNotHexLiteralKey(encryptionKey)
}

const db = new Database(dbPath, { fileMustExist: true })
if (encryptionKey !== undefined && encryptionKey !== '') {
  // CRITICAL: the key must be the first pragma issued.
  db.pragma(`key='${encryptionKey.split("'").join("''")}'`)
}
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.pragma('synchronous = NORMAL')
db.pragma(`busy_timeout = ${WRITE_WORKER_BUSY_TIMEOUT_MS}`)
db.pragma(`cache_size = ${DATABASE_CONFIG.CACHE_SIZE_KB}`)
db.pragma('temp_store = MEMORY')

const repos = createRepositories(db)

// Tasks are processed strictly in arrival order: the main-side client only
// sends the next task after the previous reply, and this chain guarantees
// ordering even for the few async tasks (BED import streams a file).
let tail: Promise<void> = Promise.resolve()

port.on('message', (request: WriteWorkerRequest) => {
  tail = tail.then(async () => {
    let response: WriteWorkerResponse
    try {
      const result = isCommitGated(request)
        ? await commitUnlessGivenUp(() => run(request))
        : await run(request)
      response = { id: request.id, ok: true, result }
    } catch (error) {
      response = { id: request.id, ok: false, error: encodeWorkerError(error) }
    }
    port.postMessage(response)
  })
})

async function run(request: WriteWorkerRequest): Promise<unknown> {
  if ('auth' in request) return applyAuthWrite(db, request.auth)
  if ('write' in request) {
    return runSessionWrite({ ...repos, database: db }, request.write, request.args)
  }
  const execute = (): Promise<unknown> => executeSqliteWriteTask(repos, request.task)
  if (request.actor === undefined) return execute()
  return runWithRequestContext({ actor: request.actor, runtime: 'desktop' }, execute)
}

/**
 * A write that hung with its drive must not come after a newer one. So it takes the lock of
 * the database before it reads anything, and is only committed if main did not give it up
 * meanwhile. If it did so too late, the newer write waits for the lock.
 */
async function commitUnlessGivenUp(write: () => Promise<unknown>): Promise<unknown> {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = await write()
    if (!mayBegin(gate)) throw new Error('Nobody waits for this write any more')
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw error
  }
}

port.on('close', () => {
  db.close()
})
