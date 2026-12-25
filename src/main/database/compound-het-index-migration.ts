/**
 * SQLite v65 (mirrors PG 0046): the compound-het index of the cohort. What it holds and
 * how it is read: shared/sql/compound-het-index-sql.ts. Only structure here: a worker
 * fills it (compound-het-index.ts), and searches read the carriers until it has.
 */
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { hasTable } from './contig-rename-sqlite'

/** Notes a changed case or family (0: none), once: single writer, so the row stays until it is used. */
const note = (caseId: string, groupId: string): string =>
  `INSERT OR IGNORE INTO compound_het_changes (case_id, group_id) VALUES (${caseId}, ${groupId});`

/** Notes a case when one of the columns changes. A partial (test) schema has not all of them. */
function noteChange(db: DatabaseType, table: string, caseId: string, wanted: string[]): string {
  const present = db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table)
  const columns = wanted.filter((column) => present.includes(column))
  if (columns.length === 0 || !present.includes(caseId)) return ''
  return `CREATE TRIGGER IF NOT EXISTS compound_het_${table}_changed
      AFTER UPDATE OF ${columns.join(', ')} ON ${table}
      WHEN ${columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')}
    BEGIN ${note(`OLD.${caseId}`, '0')}
    END;`
}

const CASE_COLUMNS = ['import_status', 'genome_build', 'variant_count']
const VARIANT_COLUMNS = ['gene_symbol', 'gt_num', 'chr', 'pos', 'ref', 'alt', 'variant_type']

const MEMBER_TRIGGERS = `
  CREATE TRIGGER IF NOT EXISTS compound_het_member_added
    AFTER INSERT ON analysis_group_members BEGIN ${note('0', 'NEW.group_id')}
  END;
  CREATE TRIGGER IF NOT EXISTS compound_het_member_changed
    AFTER UPDATE ON analysis_group_members BEGIN ${note('0', 'OLD.group_id')} ${note('0', 'NEW.group_id')}
  END;
  CREATE TRIGGER IF NOT EXISTS compound_het_member_removed
    AFTER DELETE ON analysis_group_members BEGIN ${note('0', 'OLD.group_id')}
  END;`

const CASE_DELETED_TRIGGER = `
  CREATE TRIGGER IF NOT EXISTS compound_het_case_deleted
    AFTER DELETE ON cases BEGIN ${note('OLD.id', '0')}
  END;`

/**
 * Rows written again have new rowids. Noticed here, not where it happens: an earlier version
 * of the app, which knows no index, may do it. A row that lost its last carrier is in no
 * slot. A note with a negative case makes the next fill start anew, and one is enough; this
 * version leaves one while it writes rows under their old rowids (KEEP_SUMMARY_IDS_SQL).
 */
const SUMMARY_DELETED_TRIGGER = `
  CREATE TRIGGER IF NOT EXISTS compound_het_summary_deleted
    AFTER DELETE ON cohort_variant_summary
    WHEN OLD.carrier_count > 0 AND EXISTS (SELECT 1 FROM compound_het_slots)
      AND NOT EXISTS (SELECT 1 FROM compound_het_changes WHERE case_id < 0)
    BEGIN ${note('-1', '-1')}
  END;`

export function migrateCompoundHetIndex(db: DatabaseType): void {
  const create = `
    CREATE TABLE IF NOT EXISTS compound_het_slots (
      slot INTEGER PRIMARY KEY,
      case_id INTEGER,
      group_id INTEGER NOT NULL,
      stage INTEGER NOT NULL DEFAULT 0,
      filled_chr TEXT,
      filled_pos INTEGER,
      UNIQUE (case_id, group_id)
    );
    CREATE TABLE IF NOT EXISTS compound_het_changes (
      case_id INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      PRIMARY KEY (case_id, group_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS compound_het_carriers (
      gene_symbol TEXT NOT NULL,
      word INTEGER NOT NULL,
      summary_id INTEGER NOT NULL,
      het INTEGER NOT NULL,
      paternal INTEGER NOT NULL,
      maternal INTEGER NOT NULL,
      twin INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (gene_symbol, word, summary_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_compound_het_carriers_twin
      ON compound_het_carriers (gene_symbol, word, summary_id) WHERE twin = 1;
    ${hasTable(db, 'analysis_group_members') ? MEMBER_TRIGGERS : ''}
    ${hasTable(db, 'cases') ? CASE_DELETED_TRIGGER : ''}
    ${hasTable(db, 'cohort_variant_summary') ? SUMMARY_DELETED_TRIGGER : ''}
    ${noteChange(db, 'cases', 'id', CASE_COLUMNS)}
    ${noteChange(db, 'variants', 'case_id', VARIANT_COLUMNS)}
    PRAGMA user_version = 65;
  `
  db.transaction(() => db.exec(create))()
}
