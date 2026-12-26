/**
 * SQLite migration v62 (#743): the chromosome sort of the cohort view ends with
 * `variant_type, genome_build` (cohortOrderByClause), so two summary rows that
 * share an allele keep one order on every page. The index carries both columns,
 * otherwise SQLite sorts within each allele and a deep page gets slower
 * (measured on 1.24 million rows, OFFSET 100000: 64 ms, with them 2.5 ms).
 *
 * PostgreSQL needs no counterpart: its index ends at `pos` since 0043, and the
 * rows of one position are sorted when read, whatever the later terms.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { chrRankSql } from '../../shared/sql/chromosome-order'
import { CHR_RANK_CVS_INDEX } from './chr-rank-indexes'

/** Idempotent. The caller bumps user_version in the same transaction. */
export function migrateCohortChrOrderIndex(db: Database.Database): void {
  const hasSummary =
    db
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cohort_variant_summary'`
      )
      .get() !== undefined
  if (!hasSummary) return
  db.exec(`DROP INDEX IF EXISTS ${CHR_RANK_CVS_INDEX}`)
  db.exec(
    `CREATE INDEX ${CHR_RANK_CVS_INDEX} ON cohort_variant_summary(${chrRankSql('chr')}, chr, pos, ref, alt, variant_type, genome_build)`
  )
}
