/**
 * Journal-mode and key-literal helpers shared by connection setup, the
 * plaintext → encrypted migration and the password change.
 *
 * No MainLogger / Electron imports: also loaded inside worker threads.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'

/**
 * Escape a value for use inside a single-quoted SQL literal (`key='…'`).
 *
 * SQL text ends at a NUL, so one would leave the literal open, and SQLite's
 * error message then quotes the key up to it.
 */
export function quoteSqlLiteral(value: string): string {
  if (value.includes('\0')) throw new Error('A database password cannot contain a NUL character')
  return value.split("'").join("''")
}

/**
 * Ask for `journal_mode = DELETE` and return the mode SQLite actually ended up
 * in. SQLite reports the RESULTING mode (it cannot leave WAL while another
 * connection has the file open), so callers must compare the return value
 * rather than trust the pragma.
 */
export function requestDeleteJournalMode(db: DatabaseType): string {
  return db.pragma('journal_mode = DELETE', { simple: true }) as string
}
