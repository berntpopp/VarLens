import type { PlaintextMigrationFailureReason } from '../database/plaintext-migration'
import type { EncodedWorkerError } from '../database/worker-error-codec'
import type { RekeyedCopyParams } from '../database/rekeyed-copy'

/** Main → migration worker. */
export type MigrationWorkerRequest =
  | { kind?: 'schema'; dbPath: string; encryptionKey?: string; mayCreate?: boolean }
  | { kind: 'encrypt-plaintext'; dbPath: string; dek: string; keyId: string }
  | ({ kind: 'rekey' } & RekeyedCopyParams)

/** Main's answer to 'rekey-prepared': whether the copy may replace the database. */
export type RekeyDecision = 'swap' | 'discard'

/** Migration worker → main. */
export type MigrationWorkerResponse =
  | { type: 'done'; fromVersion: number; toVersion: number; elapsedMs: number; created: boolean }
  | { type: 'encrypted'; backupPath: string }
  | { type: 'rekey-prepared' }
  | { type: 'rekeyed' }
  | {
      type: 'error'
      error: string
      reason?: PlaintextMigrationFailureReason
      /** Of an opening: the error for main to throw. */
      cause?: EncodedWorkerError
      created?: boolean
    }
