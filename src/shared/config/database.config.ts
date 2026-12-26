export const DATABASE_CONFIG = {
  /**
   * SQLite page size in bytes. 8192 is optimal for variant-heavy databases:
   * - Larger rows (variants have 20+ columns) fit better in fewer pages
   * - Fewer page reads for table scans and index lookups
   * - Must be set BEFORE any tables are created (only applies to new databases)
   */
  PAGE_SIZE: 8192,
  /** SQLite cache size in KB (negative = KB, positive = pages) */
  CACHE_SIZE_KB: -32000,
  /** SQLite cache size for import worker (64 MB, larger for bulk writes) */
  IMPORT_CACHE_SIZE_KB: -64000,
  /** Memory-mapped I/O size in bytes (1 GB — virtual address reservation is free on 64-bit) */
  MMAP_SIZE_BYTES: 1_073_741_824,
  /**
   * Free disk space the v47 chromosome-name migration needs next to the
   * database, as a multiple of its size: the pre-migration backup (1x) plus the
   * peak WAL of the rename (measured 0.84x on a 741 MB database), with margin.
   */
  CONTIG_MIGRATION_FREE_SPACE_RATIO: 2.7,
  /** The same when no row will be renamed: only the backup copy, with margin. */
  BACKUP_ONLY_FREE_SPACE_RATIO: 1.1,
  /** Busy timeout in milliseconds of every connection: SQLite blocks its thread for that long */
  BUSY_TIMEOUT_MS: 5000,
  /**
   * How long the bulk workers (import, delete, summary rebuild) wait for the
   * write lock, reading messages meanwhile (write-lock.ts). They wait for each
   * other, and a rebuild is one write transaction: 9 s for 420,000 variants,
   * minutes for a genome database. Failing the job after 5 s instead lost the
   * user's import or delete.
   */
  BULK_WORKER_LOCK_WAIT_MS: 600_000,
  /** Max rows sampled per table during ANALYZE (caps optimizer stat-gathering time) */
  ANALYSIS_LIMIT: 400,
  /** Batch insert size for variant imports */
  BATCH_INSERT_SIZE: 10_000,
  /**
   * Byte budget of one import batch (64 MiB of source data). A batch is
   * flushed at BATCH_INSERT_SIZE rows or at this many bytes, whichever comes
   * first. Typical records are 1-5 KB, so a full 10,000-row batch is 10-50 MB
   * and never reaches it; it only bites on pathologically large records.
   * Equal to the VCF line cap, so the worst case is one maximal line plus
   * the budget.
   */
  BATCH_INSERT_MAX_BYTES: 64 * 1024 * 1024,
  /** Largest batch size (rows) an import worker accepts in its start message. */
  BATCH_INSERT_MAX_ROWS: 50_000,
  /** API cache TTL in days */
  CACHE_TTL_DAYS: 30,
  /** Interval between periodic API cache cleanup runs (ms) — 6 hours */
  CACHE_CLEANUP_INTERVAL_MS: 21_600_000,
  /** Max recent databases in history */
  MAX_RECENT_DATABASES: 5,
  /** Worker pool idle timeout in ms — balances thread churn vs memory on desktop */
  WORKER_IDLE_TIMEOUT_MS: 90_000,
  /** Files SQLite keeps next to a database; writing over one corrupts it. */
  SIDECAR_SUFFIXES: ['-wal', '-shm', '-journal'],
  /**
   * Leading bytes of files that cannot be an encrypted VarLens database: the
   * cipher keeps no plaintext header, so a plain SQLite header that fails to
   * read means a damaged file, and a ZIP header means an XLSX or archive.
   */
  NON_DATABASE_SIGNATURES: ['SQLite format 3\0', 'PK\x03\x04'],
  /** User-facing copy for database-file problems. */
  MESSAGES: {
    NOT_A_DATABASE: 'This file is not a VarLens database or is damaged.',
    FILE_NOT_OPENED:
      'The database file could not be opened. Check that it was not moved, renamed or deleted, ' +
      'that its drive is connected and that you are allowed to use it.',
    NO_DATABASE_OPEN:
      'No database is open. Create or open one from the database menu in the toolbar.',
    SWITCHED: 'Another database was opened before this could be done. Nothing was changed.',
    /** The drive with the database stopped answering while something was being saved. */
    NOT_CONFIRMED:
      'The drive with the database stopped answering while your last change was being saved. ' +
      'Check whether it is there when the drive answers again.',
    /** The answer to a call of views that another database has replaced meanwhile. */
    OTHER_SHOWN: 'Another database was opened meanwhile.',
    /** After a successful open, when the key registry of this computer cannot be written. */
    KEYS_NOT_STORED:
      'Its encryption key could not be stored on this computer, so you may be asked for the ' +
      'passphrase the next time you open it.',
    EXPORT_TARGET_IS_DATABASE: 'This file is a VarLens database. Choose a different file name.'
  }
} as const
