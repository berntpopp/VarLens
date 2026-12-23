import type { PlaintextMigrationFailureReason } from '../database/plaintext-migration'
import type { RekeyedCopyParams } from '../database/rekeyed-copy'

/** Main → migration worker. */
export type MigrationWorkerRequest =
  | { kind?: 'schema'; dbPath: string; encryptionKey?: string }
  | { kind: 'encrypt-plaintext'; dbPath: string; dek: string; keyId: string }
  | ({ kind: 'rekeyed-copy' } & RekeyedCopyParams)

/** Migration worker → main. */
export type MigrationWorkerResponse =
  | { type: 'done'; fromVersion: number; toVersion: number; elapsedMs: number }
  | { type: 'encrypted'; backupPath: string }
  | { type: 'rekeyed-copy' }
  | { type: 'error'; error: string; reason?: PlaintextMigrationFailureReason }
