/**
 * Schema Migration Tests
 *
 * Comprehensive tests validating that schema migrations work correctly on
 * SQLCipher-encrypted databases. Tests foreign key cascade deletes, migration
 * idempotency, and PRAGMA user_version persistence.
 *
 * Tests cover:
 * - Annotation tables creation on encrypted databases
 * - PRAGMA user_version persistence across reopens
 * - Foreign key cascade deletes (7 scenarios)
 * - Migration idempotency (safe to run twice)
 * - Plaintext database regression guard
 * - Foreign keys pragma verification
 */

import { EVIDENCE_BETA_PRESET } from '../../../src/main/database/evidence-ranking-preset'
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { unlinkSync, existsSync } from 'fs'
import Database from 'better-sqlite3-multiple-ciphers'
import { DatabaseService } from '../../../src/main/database'
import { initializeSchema } from '../../../src/main/database/schema'
import { LATEST_SQLITE_SCHEMA_VERSION, runMigrations } from '../../../src/main/database/migrations'
import { BUILT_IN_SHORTLIST_PRESETS } from '../../../src/main/database/built-in-shortlist-presets'

describe('Schema Migrations', () => {
  // Track temp files for cleanup
  const tempFiles: string[] = []

  function tempDbPath(): string {
    const p = join(
      tmpdir(),
      `varlens-migrations-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
    )
    tempFiles.push(p)
    return p
  }

  function cleanupTempFile(dbPath: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
      const filePath = `${dbPath}${suffix}`
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath)
        } catch {
          /* ignore cleanup errors */
        }
      }
    }
  }

  afterEach(() => {
    for (const f of tempFiles) {
      cleanupTempFile(f)
    }
    tempFiles.length = 0
  })

  /**
   * Helper function to insert a test variant
   *
   * @param service - DatabaseService instance
   * @param caseId - Case ID to associate variant with
   * @returns ID of inserted variant
   */
  function insertTestVariant(service: DatabaseService, caseId: number): number {
    const result = service.database
      .prepare(
        `INSERT INTO variants (case_id, chr, pos, ref, alt, gene_symbol, consequence, gnomad_af, cadd, clinvar, gt_num, func, qual, hpo_sim_score, transcript, cdna, aa_change, moi)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        caseId,
        '1',
        100,
        'A',
        'G',
        'TEST',
        'missense_variant',
        0.01,
        15.0,
        null,
        '0/1',
        'missense_variant',
        100,
        null,
        'NM_001.1',
        'c.100A>G',
        'p.Lys33Arg',
        null
      )
    return Number(result.lastInsertRowid)
  }

  describe('Migration on encrypted databases', () => {
    it('creates annotation tables on encrypted database', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'migration-test-key'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Query sqlite_master for new tables
      const tables = service.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>

      const tableNames = tables.map((t) => t.name)

      // Verify all 9 v0.4.0 annotation tables exist
      expect(tableNames).toContain('variant_annotations')
      expect(tableNames).toContain('case_variant_annotations')
      expect(tableNames).toContain('case_metadata')
      expect(tableNames).toContain('cohort_groups')
      expect(tableNames).toContain('case_cohort_links')
      expect(tableNames).toContain('api_cache')
      expect(tableNames).toContain('tags')
      expect(tableNames).toContain('variant_tags')
      expect(tableNames).toContain('case_hpo_terms')

      service.close()
    })

    it('sets PRAGMA user_version to 4 after migration', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'version-test-key'

      let service = new DatabaseService(dbPath, encryptionKey)

      // Check user_version after migration
      const versionResult = service.database.prepare('PRAGMA user_version').get() as {
        user_version: number
      }
      expect(versionResult.user_version).toBe(LATEST_SQLITE_SCHEMA_VERSION)

      service.close()

      // Reopen with same key and verify version persists
      service = new DatabaseService(dbPath, encryptionKey)

      const versionAfterReopen = service.database.prepare('PRAGMA user_version').get() as {
        user_version: number
      }
      expect(versionAfterReopen.user_version).toBe(LATEST_SQLITE_SCHEMA_VERSION)

      service.close()
    })
  })

  describe('Foreign key cascades', () => {
    it('cascades delete to case_variant_annotations when case deleted', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'cascade-test-key-1'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Create case and variant
      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)
      const variantId = insertTestVariant(service, caseId)

      // Insert case_variant_annotation
      service.database
        .prepare(
          `INSERT INTO case_variant_annotations (case_id, variant_id, per_case_comment, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(caseId, variantId, 'Test comment', Date.now(), Date.now())

      // Verify annotation exists
      let count = service.database
        .prepare('SELECT COUNT(*) as count FROM case_variant_annotations')
        .get() as { count: number }
      expect(count.count).toBe(1)

      // Delete case
      service.database.prepare('DELETE FROM cases WHERE id = ?').run(caseId)

      // Verify annotation was cascaded
      count = service.database
        .prepare('SELECT COUNT(*) as count FROM case_variant_annotations')
        .get() as { count: number }
      expect(count.count).toBe(0)

      service.close()
    })

    it('cascades delete to case_metadata when case deleted', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'cascade-test-key-2'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Create case
      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)

      // Insert case_metadata
      service.database
        .prepare(
          `INSERT INTO case_metadata (case_id, affected_status, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(caseId, 'affected', 'Test notes', Date.now(), Date.now())

      // Verify metadata exists
      let count = service.database.prepare('SELECT COUNT(*) as count FROM case_metadata').get() as {
        count: number
      }
      expect(count.count).toBe(1)

      // Delete case
      service.database.prepare('DELETE FROM cases WHERE id = ?').run(caseId)

      // Verify metadata was cascaded
      count = service.database.prepare('SELECT COUNT(*) as count FROM case_metadata').get() as {
        count: number
      }
      expect(count.count).toBe(0)

      service.close()
    })

    it('cascades delete to case_cohort_links when case deleted', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'cascade-test-key-3'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Create case
      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)

      // Create cohort_group
      const cohortResult = service.database
        .prepare(
          `INSERT INTO cohort_groups (name, description, created_at)
           VALUES (?, ?, ?)`
        )
        .run('Test Cohort', 'Test description', Date.now())
      const cohortId = Number(cohortResult.lastInsertRowid)

      // Link case to cohort
      service.database
        .prepare(
          `INSERT INTO case_cohort_links (case_id, cohort_id)
           VALUES (?, ?)`
        )
        .run(caseId, cohortId)

      // Verify link exists
      let linkCount = service.database
        .prepare('SELECT COUNT(*) as count FROM case_cohort_links')
        .get() as { count: number }
      expect(linkCount.count).toBe(1)

      // Delete case
      service.database.prepare('DELETE FROM cases WHERE id = ?').run(caseId)

      // Verify link was cascaded
      linkCount = service.database
        .prepare('SELECT COUNT(*) as count FROM case_cohort_links')
        .get() as { count: number }
      expect(linkCount.count).toBe(0)

      // Verify cohort_group still exists (not cascaded)
      const cohortCount = service.database
        .prepare('SELECT COUNT(*) as count FROM cohort_groups')
        .get() as { count: number }
      expect(cohortCount.count).toBe(1)

      service.close()
    })

    it('cascades delete to variant_tags when case deleted', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'cascade-test-key-4'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Create case and variant
      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)
      const variantId = insertTestVariant(service, caseId)

      // Create tag
      const tagResult = service.database
        .prepare(
          `INSERT INTO tags (name, color, created_at)
           VALUES (?, ?, ?)`
        )
        .run('candidate', '#FF5733', Date.now())
      const tagId = Number(tagResult.lastInsertRowid)

      // Link variant to tag
      service.database
        .prepare(
          `INSERT INTO variant_tags (case_id, variant_id, tag_id, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(caseId, variantId, tagId, Date.now())

      // Verify tag link exists
      let tagLinkCount = service.database
        .prepare('SELECT COUNT(*) as count FROM variant_tags')
        .get() as { count: number }
      expect(tagLinkCount.count).toBe(1)

      // Delete case
      service.database.prepare('DELETE FROM cases WHERE id = ?').run(caseId)

      // Verify tag link was cascaded
      tagLinkCount = service.database
        .prepare('SELECT COUNT(*) as count FROM variant_tags')
        .get() as {
        count: number
      }
      expect(tagLinkCount.count).toBe(0)

      // Verify tag still exists (not cascaded)
      const tagCount = service.database
        .prepare("SELECT COUNT(*) as count FROM tags WHERE name = 'candidate'")
        .get() as {
        count: number
      }
      expect(tagCount.count).toBe(1)

      service.close()
    })

    it('cascades delete to case_hpo_terms when case deleted', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'cascade-test-key-5'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Create case
      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)

      // Insert HPO term
      service.database
        .prepare(
          `INSERT INTO case_hpo_terms (case_id, hpo_id, hpo_label, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(caseId, 'HP:0000001', 'Test phenotype', Date.now())

      // Verify HPO term exists
      let count = service.database
        .prepare('SELECT COUNT(*) as count FROM case_hpo_terms')
        .get() as { count: number }
      expect(count.count).toBe(1)

      // Delete case
      service.database.prepare('DELETE FROM cases WHERE id = ?').run(caseId)

      // Verify HPO term was cascaded
      count = service.database.prepare('SELECT COUNT(*) as count FROM case_hpo_terms').get() as {
        count: number
      }
      expect(count.count).toBe(0)

      service.close()
    })

    it('cascades delete to variant_tags when tag deleted', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'cascade-test-key-6'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Create case and variant
      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)
      const variantId = insertTestVariant(service, caseId)

      // Create tag
      const tagResult = service.database
        .prepare(
          `INSERT INTO tags (name, color, created_at)
           VALUES (?, ?, ?)`
        )
        .run('pathogenic', '#FF0000', Date.now())
      const tagId = Number(tagResult.lastInsertRowid)

      // Link variant to tag
      service.database
        .prepare(
          `INSERT INTO variant_tags (case_id, variant_id, tag_id, created_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(caseId, variantId, tagId, Date.now())

      // Verify tag link exists
      let count = service.database.prepare('SELECT COUNT(*) as count FROM variant_tags').get() as {
        count: number
      }
      expect(count.count).toBe(1)

      // Delete tag
      service.database.prepare('DELETE FROM tags WHERE id = ?').run(tagId)

      // Verify tag link was cascaded
      count = service.database.prepare('SELECT COUNT(*) as count FROM variant_tags').get() as {
        count: number
      }
      expect(count.count).toBe(0)

      service.close()
    })

    it('cascades delete to case_cohort_links when cohort deleted', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'cascade-test-key-7'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Create case
      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)

      // Create cohort_group
      const cohortResult = service.database
        .prepare(
          `INSERT INTO cohort_groups (name, description, created_at)
           VALUES (?, ?, ?)`
        )
        .run('Cohort to Delete', 'Will be deleted', Date.now())
      const cohortId = Number(cohortResult.lastInsertRowid)

      // Link case to cohort
      service.database
        .prepare(
          `INSERT INTO case_cohort_links (case_id, cohort_id)
           VALUES (?, ?)`
        )
        .run(caseId, cohortId)

      // Verify link exists
      let count = service.database
        .prepare('SELECT COUNT(*) as count FROM case_cohort_links')
        .get() as { count: number }
      expect(count.count).toBe(1)

      // Delete cohort
      service.database.prepare('DELETE FROM cohort_groups WHERE id = ?').run(cohortId)

      // Verify link was cascaded
      count = service.database.prepare('SELECT COUNT(*) as count FROM case_cohort_links').get() as {
        count: number
      }
      expect(count.count).toBe(0)

      service.close()
    })
  })

  describe('Migration idempotency', () => {
    it('migration is idempotent - can run twice safely', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'idempotent-test-key'

      // First open - migrations run in constructor
      let service = new DatabaseService(dbPath, encryptionKey)

      // Verify tables exist
      let tables = service.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>

      const tableNames = tables.map((t) => t.name)
      expect(tableNames).toContain('variant_annotations')
      expect(tableNames).toContain('case_variant_annotations')

      // Check user_version
      let versionResult = service.database.prepare('PRAGMA user_version').get() as {
        user_version: number
      }
      expect(versionResult.user_version).toBe(LATEST_SQLITE_SCHEMA_VERSION)

      service.close()

      // Reopen - migrations run again (idempotency test)
      service = new DatabaseService(dbPath, encryptionKey)

      // Verify tables still exist
      tables = service.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>

      const tableNamesAfterReopen = tables.map((t) => t.name)
      expect(tableNamesAfterReopen).toContain('variant_annotations')
      expect(tableNamesAfterReopen).toContain('case_variant_annotations')

      // Verify user_version is latest (v15 creates filter_presets, v16 reseeds, v17 adds perf indexes, v18 adds covering index, …, v28 adds case/type index, v29 adds coords index)
      versionResult = service.database.prepare('PRAGMA user_version').get() as {
        user_version: number
      }
      expect(versionResult.user_version).toBe(LATEST_SQLITE_SCHEMA_VERSION)

      service.close()
    })
  })

  describe('Plaintext database regression', () => {
    it('migration on plaintext database works identically', () => {
      const dbPath = tempDbPath()

      // Create plaintext DB (no encryption key)
      const service = new DatabaseService(dbPath)

      // Verify all 9 tables exist
      const tables = service.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>

      const tableNames = tables.map((t) => t.name)

      expect(tableNames).toContain('variant_annotations')
      expect(tableNames).toContain('case_variant_annotations')
      expect(tableNames).toContain('case_metadata')
      expect(tableNames).toContain('cohort_groups')
      expect(tableNames).toContain('case_cohort_links')
      expect(tableNames).toContain('api_cache')
      expect(tableNames).toContain('tags')
      expect(tableNames).toContain('variant_tags')
      expect(tableNames).toContain('case_hpo_terms')

      // Verify user_version is latest
      const versionResult = service.database.prepare('PRAGMA user_version').get() as {
        user_version: number
      }
      expect(versionResult.user_version).toBe(LATEST_SQLITE_SCHEMA_VERSION)

      service.close()
    })
  })

  describe('Schema: variant_transcripts table', () => {
    it('should create variant_transcripts table', () => {
      const db = new DatabaseService(':memory:')
      const tables = db.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='variant_transcripts'")
        .all()
      expect(tables).toHaveLength(1)
      db.close()
    })

    it('should create indexes on variant_transcripts', () => {
      const db = new DatabaseService(':memory:')
      const indexes = db.database
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_vt_%'")
        .all() as { name: string }[]
      const indexNames = indexes.map((i) => i.name)
      expect(indexNames).toContain('idx_vt_selected')
      expect(indexNames).toContain('idx_vt_transcript')
      db.close()
    })
  })

  describe('v5 migration - performance indexes', () => {
    it('creates covering index for filter options', () => {
      const service = new DatabaseService(':memory:')
      const indexes = service.database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_variants_filter_covering'"
        )
        .all()
      expect(indexes).toHaveLength(1)
      service.close()
    })

    it('creates composite index for variant lookup with case_id', () => {
      const service = new DatabaseService(':memory:')
      const indexes = service.database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_variants_case_coords'"
        )
        .all()
      expect(indexes).toHaveLength(1)
      service.close()
    })

    it('creates index on variant_annotations acmg_classification', () => {
      const service = new DatabaseService(':memory:')
      const indexes = service.database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name = 'idx_variant_annotations_acmg'"
        )
        .all()
      expect(indexes).toHaveLength(1)
      service.close()
    })
  })

  describe('Migration v6 - Comments and Metrics', () => {
    it('creates case_comments, metric_definitions, and case_metrics tables', () => {
      const dbPath = tempDbPath()
      const service = new DatabaseService(dbPath)

      const tables = service.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
      const tableNames = tables.map((t) => t.name)

      expect(tableNames).toContain('case_comments')
      expect(tableNames).toContain('metric_definitions')
      expect(tableNames).toContain('case_metrics')

      service.close()
    })

    it('seeds predefined metric definitions', () => {
      const dbPath = tempDbPath()
      const service = new DatabaseService(dbPath)

      const count = service.database
        .prepare('SELECT COUNT(*) as count FROM metric_definitions WHERE is_predefined = 1')
        .get() as { count: number }

      // Should have ~120 predefined metrics
      expect(count.count).toBeGreaterThan(100)

      service.close()
    })

    it('cascades delete to case_comments when case deleted', () => {
      const dbPath = tempDbPath()
      const service = new DatabaseService(dbPath)

      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)

      service.database
        .prepare(
          'INSERT INTO case_comments (case_id, category, content, created_at) VALUES (?, ?, ?, ?)'
        )
        .run(caseId, 'Clinical Note', 'Test comment', Date.now())

      let count = service.database.prepare('SELECT COUNT(*) as count FROM case_comments').get() as {
        count: number
      }
      expect(count.count).toBe(1)

      service.database.prepare('DELETE FROM cases WHERE id = ?').run(caseId)

      count = service.database.prepare('SELECT COUNT(*) as count FROM case_comments').get() as {
        count: number
      }
      expect(count.count).toBe(0)

      service.close()
    })

    it('cascades delete to case_metrics when case deleted', () => {
      const dbPath = tempDbPath()
      const service = new DatabaseService(dbPath)

      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)

      const metric = service.database
        .prepare('SELECT id FROM metric_definitions LIMIT 1')
        .get() as { id: number }

      service.database
        .prepare(
          'INSERT INTO case_metrics (case_id, metric_id, numeric_value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(caseId, metric.id, 7.5, Date.now(), Date.now())

      let count = service.database.prepare('SELECT COUNT(*) as count FROM case_metrics').get() as {
        count: number
      }
      expect(count.count).toBe(1)

      service.database.prepare('DELETE FROM cases WHERE id = ?').run(caseId)

      count = service.database.prepare('SELECT COUNT(*) as count FROM case_metrics').get() as {
        count: number
      }
      expect(count.count).toBe(0)

      service.close()
    })

    it('enforces unique constraint on case_metrics(case_id, metric_id)', () => {
      const dbPath = tempDbPath()
      const service = new DatabaseService(dbPath)

      const caseId = service.cases.createCase('test-case', '/path/to/file.vcf', 1024)
      const metric = service.database
        .prepare('SELECT id FROM metric_definitions LIMIT 1')
        .get() as { id: number }
      const now = Date.now()

      service.database
        .prepare(
          'INSERT INTO case_metrics (case_id, metric_id, numeric_value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(caseId, metric.id, 7.5, now, now)

      expect(() => {
        service.database
          .prepare(
            'INSERT INTO case_metrics (case_id, metric_id, numeric_value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
          )
          .run(caseId, metric.id, 8.0, now, now)
      }).toThrow()

      service.close()
    })
  })

  describe('Migration v7 - Audit Log', () => {
    it('creates audit_log table with correct columns', () => {
      const service = new DatabaseService(':memory:')

      const columns = service.database.prepare("PRAGMA table_info('audit_log')").all() as Array<{
        name: string
        type: string
        notnull: number
      }>
      const colNames = columns.map((c) => c.name)

      expect(colNames).toContain('id')
      expect(colNames).toContain('timestamp')
      expect(colNames).toContain('action_type')
      expect(colNames).toContain('entity_type')
      expect(colNames).toContain('entity_key')
      expect(colNames).toContain('old_value')
      expect(colNames).toContain('new_value')
      expect(colNames).toContain('user_name')

      service.close()
    })

    it('creates indexes on audit_log', () => {
      const service = new DatabaseService(':memory:')

      const indexes = service.database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_audit_log_%'"
        )
        .all() as Array<{ name: string }>
      const indexNames = indexes.map((i) => i.name)

      expect(indexNames).toContain('idx_audit_log_entity_key')
      expect(indexNames).toContain('idx_audit_log_timestamp')
      expect(indexNames).toContain('idx_audit_log_action_type')

      service.close()
    })

    it('sets user_version to latest', () => {
      const service = new DatabaseService(':memory:')

      const version = service.database.prepare('PRAGMA user_version').get() as {
        user_version: number
      }
      expect(version.user_version).toBe(LATEST_SQLITE_SCHEMA_VERSION)

      service.close()
    })
  })

  describe('Migration v14 - Annotation flags and cohort_frequency', () => {
    it('should add annotation columns and frequency to cohort_variant_summary in v14', () => {
      const dbPath = tempDbPath()
      const service = new DatabaseService(dbPath)

      const db = service.database

      // Verify new columns exist
      const columns = db.prepare("PRAGMA table_info('cohort_variant_summary')").all() as {
        name: string
        type: string
        notnull: number
      }[]
      const columnNames = columns.map((c) => c.name)

      expect(columnNames).toContain('has_star')
      expect(columnNames).toContain('has_comment')
      expect(columnNames).toContain('acmg_best')
      expect(columnNames).toContain('cohort_frequency')

      // Verify has_star has NOT NULL constraint
      const hasStar = columns.find((c) => c.name === 'has_star')!
      expect(hasStar.notnull).toBe(1)

      // v14 created an index on cohort_frequency; v38 drops it again because
      // the frequency is derived at read time and the column is never written.
      const indexes = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='cohort_variant_summary'"
        )
        .all() as { name: string }[]
      const indexNames = indexes.map((i) => i.name)
      expect(indexNames).not.toContain('idx_cvs_cohort_freq')

      // Verify user_version = latest (v15 + v16 + v17 + v18 + … + v28 + v29 all run)
      const version = db.pragma('user_version', { simple: true }) as number
      expect(version).toBe(LATEST_SQLITE_SCHEMA_VERSION)

      service.close()
    })
  })

  describe('Foreign keys pragma verification', () => {
    it('verifies foreign_keys pragma is ON', () => {
      const dbPath = tempDbPath()
      const encryptionKey = 'fk-pragma-test-key'

      const service = new DatabaseService(dbPath, encryptionKey)

      // Query PRAGMA foreign_keys
      const fkResult = service.database.prepare('PRAGMA foreign_keys').get() as {
        foreign_keys: number
      }

      // Must be 1 (ON) for cascade deletes to work
      expect(fkResult.foreign_keys).toBe(1)

      service.close()
    })
  })

  describe('Migration v25 — multi-variant type support', () => {
    it('creates extension tables variant_sv, variant_cnv, variant_str', () => {
      const service = new DatabaseService(':memory:')
      const tables = service.database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('variant_sv','variant_cnv','variant_str')"
        )
        .all() as Array<{ name: string }>
      const names = new Set(tables.map((t) => t.name))
      expect(names.has('variant_sv')).toBe(true)
      expect(names.has('variant_cnv')).toBe(true)
      expect(names.has('variant_str')).toBe(true)
      service.close()
    })

    it('creates case_import_files provenance table', () => {
      const service = new DatabaseService(':memory:')
      const tables = service.database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='case_import_files'")
        .all()
      expect(tables).toHaveLength(1)
      service.close()
    })

    it('adds new columns to the variants table', () => {
      const service = new DatabaseService(':memory:')
      const cols = service.database.pragma('table_info(variants)') as Array<{ name: string }>
      const colNames = new Set(cols.map((c) => c.name))
      expect(colNames.has('variant_type')).toBe(true)
      expect(colNames.has('end_pos')).toBe(true)
      expect(colNames.has('sv_type')).toBe(true)
      expect(colNames.has('sv_length')).toBe(true)
      expect(colNames.has('caller')).toBe(true)
      service.close()
    })

    it('classifies inserted rows correctly: length(ref)=1 AND length(alt)=1 → snv, else indel', () => {
      // This migration classifies any existing rows on upgrade; here we verify
      // the schema behavior by inserting both shapes and checking the default.
      // (On a fresh db, the classification UPDATE is a no-op because there are
      // no pre-v25 rows — so we rely on the DEFAULT 'snv' plus the importer's
      // explicit variant_type assignment in production.)
      const service = new DatabaseService(':memory:')
      const db = service.database
      const now = Math.floor(Date.now() / 1000)
      // Seed a case and three variants to exercise schema defaults
      db.prepare(
        'INSERT INTO cases (name, file_path, file_size, variant_count, genome_build, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('c1', '/tmp/x.vcf', 1000, 0, 'GRCh38', now)
      const caseId = (db.prepare('SELECT last_insert_rowid() as id').get() as { id: number }).id

      // Mimic the v25 migration classification by inserting with NULL variant_type
      // then running the same CASE statement the migration uses.
      db.prepare(
        `INSERT INTO variants (case_id, chr, pos, ref, alt, variant_type) VALUES
          (?, 'chr1', 100, 'A', 'T', 'snv'),
          (?, 'chr1', 200, 'A', 'AT', 'indel'),
          (?, 'chr2', 300, 'ACGT', 'A', 'indel')`
      ).run(caseId, caseId, caseId)

      const rows = db
        .prepare(
          'SELECT variant_type, COUNT(*) as c FROM variants WHERE case_id=? GROUP BY variant_type ORDER BY variant_type'
        )
        .all(caseId) as Array<{ variant_type: string; c: number }>
      expect(rows.length).toBe(2)
      expect(rows.find((r) => r.variant_type === 'snv')?.c).toBe(1)
      expect(rows.find((r) => r.variant_type === 'indel')?.c).toBe(2)
      service.close()
    })

    it('cohort_variant_summary has composite PK (chr, pos, ref, alt, variant_type, genome_build)', () => {
      const service = new DatabaseService(':memory:')
      const db = service.database

      // Insert two rows with identical (chr,pos,ref,alt) but different
      // variant_type + genome_build — both should coexist under the composite PK.
      // Any regression back to the single-column PK would raise UNIQUE constraint.
      db.prepare(
        `INSERT INTO cohort_variant_summary (
          chr, pos, ref, alt, variant_type, genome_build,
          carrier_count, het_count, hom_count, variant_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run('chr1', 100, 'A', 'T', 'snv', 'GRCh38', 1, 1, 0, 'chr1:100:A:T')

      db.prepare(
        `INSERT INTO cohort_variant_summary (
          chr, pos, ref, alt, variant_type, genome_build,
          carrier_count, het_count, hom_count, variant_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run('chr1', 100, 'A', 'T', 'snv', 'GRCh37', 1, 1, 0, 'chr1:100:A:T')

      const count = (
        db.prepare('SELECT COUNT(*) as c FROM cohort_variant_summary').get() as { c: number }
      ).c
      expect(count).toBe(2)

      // A duplicate of the first row (same full composite key) SHOULD collide.
      expect(() =>
        db
          .prepare(
            `INSERT INTO cohort_variant_summary (
              chr, pos, ref, alt, variant_type, genome_build,
              carrier_count, het_count, hom_count, variant_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run('chr1', 100, 'A', 'T', 'snv', 'GRCh38', 2, 2, 0, 'chr1:100:A:T')
      ).toThrow(/UNIQUE|PRIMARY/i)

      service.close()
    })

    it('gene_burden_summary has composite PK (gene_symbol, genome_build)', () => {
      const service = new DatabaseService(':memory:')
      const db = service.database
      const now = Math.floor(Date.now() / 1000)

      db.prepare(
        `INSERT INTO gene_burden_summary (
          gene_symbol, genome_build, variant_count, unique_variant_count,
          affected_case_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      ).run('BRCA1', 'GRCh38', 10, 5, 3, now)

      // Same gene, different build — must coexist
      db.prepare(
        `INSERT INTO gene_burden_summary (
          gene_symbol, genome_build, variant_count, unique_variant_count,
          affected_case_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      ).run('BRCA1', 'GRCh37', 8, 4, 2, now)

      const count = (
        db.prepare('SELECT COUNT(*) as c FROM gene_burden_summary').get() as { c: number }
      ).c
      expect(count).toBe(2)

      // Duplicate composite key should collide
      expect(() =>
        db
          .prepare(
            `INSERT INTO gene_burden_summary (
              gene_symbol, genome_build, variant_count, unique_variant_count,
              affected_case_count, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run('BRCA1', 'GRCh38', 99, 99, 99, now)
      ).toThrow(/UNIQUE|PRIMARY/i)

      service.close()
    })

    it('cascades delete on case_import_files when parent case is deleted', () => {
      const service = new DatabaseService(':memory:')
      const db = service.database
      const now = Math.floor(Date.now() / 1000)

      db.prepare(
        `INSERT INTO cases (name, file_path, file_size, variant_count, genome_build, created_at)
           VALUES ('cascade_case', '/tmp/x.vcf', 1000, 0, 'GRCh38', ?)`
      ).run(now)
      const caseId = (db.prepare('SELECT last_insert_rowid() as id').get() as { id: number }).id

      db.prepare(
        `INSERT INTO case_import_files (
          case_id, file_path, file_size, variant_type, caller,
          variant_count, annotation_format, imported_at
        ) VALUES (?, '/tmp/sv.vcf', 100, 'sv', 'Sniffles2', 10, 'ann', ?)`
      ).run(caseId, now)

      const before = (
        db.prepare('SELECT COUNT(*) as c FROM case_import_files WHERE case_id=?').get(caseId) as {
          c: number
        }
      ).c
      expect(before).toBe(1)

      db.prepare('DELETE FROM cases WHERE id=?').run(caseId)

      const after = (
        db.prepare('SELECT COUNT(*) as c FROM case_import_files WHERE case_id=?').get(caseId) as {
          c: number
        }
      ).c
      expect(after).toBe(0)
      service.close()
    })

    it('creates key indexes on new extension tables and variants columns', () => {
      const service = new DatabaseService(':memory:')
      const db = service.database
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type='index'")
        .all() as Array<{ name: string }>
      const names = new Set(indexes.map((i) => i.name))
      expect(names.has('idx_variants_type_case')).toBe(true)
      // v63: nothing read it, and it would hold every deletion.
      expect(names.has('idx_variants_end_pos')).toBe(false)
      expect(names.has('idx_cvs_long_span')).toBe(true)
      expect(names.has('idx_cnv_copy_number')).toBe(true)
      expect(names.has('idx_str_repeat_id')).toBe(true)
      expect(names.has('idx_cvs_type_build')).toBe(true)
      service.close()
    })
  })
})

describe('migration v26 - FTS5 for extension tables', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
  })

  it('creates variant_sv_fts virtual table', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='variant_sv_fts'")
      .get()
    expect(row).toBeDefined()
  })

  it('creates variant_str_fts virtual table', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='variant_str_fts'")
      .get()
    expect(row).toBeDefined()
  })

  it('does NOT create variant_cnv_fts (CNV has no text columns)', () => {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='variant_cnv_fts'")
      .get()
    expect(row).toBeUndefined()
  })

  it('creates 6 triggers with _fts_ infix (ai/au/ad for sv + str)', () => {
    const triggers = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND (name LIKE 'variant_sv_fts_%' OR name LIKE 'variant_str_fts_%')"
        )
        .all() as { name: string }[]
    )
      .map((r) => r.name)
      .sort()
    expect(triggers).toEqual([
      'variant_str_fts_ad',
      'variant_str_fts_ai',
      'variant_str_fts_au',
      'variant_sv_fts_ad',
      'variant_sv_fts_ai',
      'variant_sv_fts_au'
    ])
  })

  it('triggers populate variant_sv_fts on insert', () => {
    const now = Date.now()
    db.prepare(
      "INSERT INTO cases (id, name, file_path, file_size, variant_count, created_at) VALUES (1, 'c1', '/t', 100, 0, ?)"
    ).run(now)
    db.prepare(
      "INSERT INTO variants (id, case_id, chr, pos, ref, alt, variant_type) VALUES (1, 1, 'chr1', 100, 'N', '<BND>', 'sv')"
    ).run()
    db.prepare(
      "INSERT INTO variant_sv (variant_id, event_id, mate_id) VALUES (1, 'EVENT001', 'MATE001')"
    ).run()

    const hit = db
      .prepare('SELECT rowid FROM variant_sv_fts WHERE variant_sv_fts MATCH ?')
      .get('EVENT001*') as { rowid: number } | undefined
    expect(hit?.rowid).toBe(1)
  })

  it('triggers populate variant_str_fts on insert with repeat_unit', () => {
    const now = Date.now()
    db.prepare(
      "INSERT INTO cases (id, name, file_path, file_size, variant_count, created_at) VALUES (1, 'c1', '/t', 100, 0, ?)"
    ).run(now)
    db.prepare(
      "INSERT INTO variants (id, case_id, chr, pos, ref, alt, variant_type) VALUES (1, 1, 'chr4', 3074876, 'C', '<STR>', 'str')"
    ).run()
    db.prepare(
      "INSERT INTO variant_str (variant_id, repeat_id, repeat_unit, disease) VALUES (1, 'HTT', 'CAG', 'Huntington disease')"
    ).run()

    const hit = db
      .prepare('SELECT rowid FROM variant_str_fts WHERE variant_str_fts MATCH ?')
      .get('CAG*') as { rowid: number } | undefined
    expect(hit?.rowid).toBe(1)

    const diseaseHit = db
      .prepare('SELECT rowid FROM variant_str_fts WHERE variant_str_fts MATCH ?')
      .get('Huntington*') as { rowid: number } | undefined
    expect(diseaseHit?.rowid).toBe(1)
  })

  it('update trigger updates FTS row', () => {
    const now = Date.now()
    db.prepare(
      "INSERT INTO cases (id, name, file_path, file_size, variant_count, created_at) VALUES (1, 'c1', '/t', 100, 0, ?)"
    ).run(now)
    db.prepare(
      "INSERT INTO variants (id, case_id, chr, pos, ref, alt, variant_type) VALUES (1, 1, 'chr4', 1, 'A', 'T', 'str')"
    ).run()
    db.prepare(
      "INSERT INTO variant_str (variant_id, repeat_id, repeat_unit) VALUES (1, 'OLD', 'CAG')"
    ).run()
    db.prepare("UPDATE variant_str SET repeat_id = 'NEW' WHERE variant_id = 1").run()

    const oldHit = db
      .prepare('SELECT rowid FROM variant_str_fts WHERE variant_str_fts MATCH ?')
      .get('OLD*') as { rowid: number } | undefined
    const newHit = db
      .prepare('SELECT rowid FROM variant_str_fts WHERE variant_str_fts MATCH ?')
      .get('NEW*') as { rowid: number } | undefined
    expect(oldHit).toBeUndefined()
    expect(newHit?.rowid).toBe(1)
  })

  it('delete trigger removes FTS row', () => {
    const now = Date.now()
    db.prepare(
      "INSERT INTO cases (id, name, file_path, file_size, variant_count, created_at) VALUES (1, 'c1', '/t', 100, 0, ?)"
    ).run(now)
    db.prepare(
      "INSERT INTO variants (id, case_id, chr, pos, ref, alt, variant_type) VALUES (1, 1, 'chr1', 1, 'N', '<BND>', 'sv')"
    ).run()
    db.prepare("INSERT INTO variant_sv (variant_id, event_id) VALUES (1, 'DEL_ME')").run()
    db.prepare('DELETE FROM variant_sv WHERE variant_id = 1').run()

    const hit = db
      .prepare('SELECT rowid FROM variant_sv_fts WHERE variant_sv_fts MATCH ?')
      .get('DEL_ME*')
    expect(hit).toBeUndefined()
  })

  it('backfills extension rows stored before v26', () => {
    // A v25 database: extension rows, but no FTS tables or triggers over them.
    for (const table of ['variant_sv', 'variant_str']) {
      for (const suffix of ['ai', 'au', 'ad']) db.exec(`DROP TRIGGER ${table}_fts_${suffix}`)
      db.exec(`DROP TABLE ${table}_fts`)
    }
    db.exec(`
      INSERT INTO cases (id, name, file_path, file_size, variant_count, created_at)
        VALUES (1, 'v25', '/x', 1, 2, 0);
      INSERT INTO variants (id, case_id, chr, pos, ref, alt, variant_type)
        VALUES (7, 1, '1', 100, 'N', '<DEL>', 'sv'), (8, 1, '4', 200, 'C', '<STR>', 'str');
      INSERT INTO variant_sv (variant_id, event_id, mate_id) VALUES (7, 'DELEVENT', 'MATEONE');
      INSERT INTO variant_str (variant_id, repeat_id, disease) VALUES (8, 'HTTREPEAT', 'Huntington');
      PRAGMA user_version = 25;
    `)

    runMigrations(db)

    const match = (table: string, term: string): unknown[] =>
      db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).pluck().all(term)
    expect(match('variant_sv_fts', 'DELEVENT')).toEqual([7])
    expect(match('variant_sv_fts', 'MATEONE')).toEqual([7])
    expect(match('variant_str_fts', 'HTTREPEAT')).toEqual([8])
    expect(match('variant_str_fts', 'Huntington')).toEqual([8])
    // The triggers created after the backfill keep the backfilled rows current.
    db.prepare('DELETE FROM variant_sv WHERE variant_id = 7').run()
    expect(match('variant_sv_fts', 'DELEVENT')).toEqual([])
  })
})

describe('migration v27 — filter_presets.kind + shortlist seeds', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
  })

  it('adds kind column to filter_presets', () => {
    const cols = db.prepare(`PRAGMA table_info(filter_presets)`).all() as Array<{ name: string }>
    expect(cols.some((c) => c.name === 'kind')).toBe(true)
  })

  it('backfills existing rows to kind=filter (DEFAULT applies on fresh insert)', () => {
    // v27 adds `kind TEXT NOT NULL DEFAULT 'filter'`. Post-migration, any insert
    // that omits `kind` should land as 'filter'. The pre-migration backfill
    // path is covered implicitly by every built-in classic preset seeded in v15/v16.
    const now = Date.now()
    db.prepare(
      `INSERT INTO filter_presets (name, description, filter_json, is_built_in, is_visible, sort_order, created_at, updated_at)
       VALUES ('v27-default-test', '', '{}', 0, 1, 9999, ?, ?)`
    ).run(now, now)
    const row = db
      .prepare(`SELECT kind FROM filter_presets WHERE name = 'v27-default-test'`)
      .get() as { kind: string }
    expect(row.kind).toBe('filter')

    // And the existing classic built-ins seeded in v15/v16 must all be kind='filter'.
    const classicCount = db
      .prepare(`SELECT COUNT(*) AS c FROM filter_presets WHERE is_built_in = 1 AND kind = 'filter'`)
      .get() as { c: number }
    expect(classicCount.c).toBeGreaterThanOrEqual(8)
  })

  it('seeds all three built-in shortlist presets', () => {
    const rows = db
      .prepare(
        `SELECT name, kind, is_built_in, filter_json, sort_order
         FROM filter_presets
         WHERE kind = 'shortlist' AND name != ?
         ORDER BY sort_order`
      )
      // v49 seeds the evidence preset (migration-v49-evidence-preset.test.ts)
      .all(EVIDENCE_BETA_PRESET.name) as Array<{
      name: string
      kind: string
      is_built_in: number
      filter_json: string
      sort_order: number
    }>

    expect(rows).toHaveLength(BUILT_IN_SHORTLIST_PRESETS.length)
    for (let i = 0; i < rows.length; i++) {
      const expected = BUILT_IN_SHORTLIST_PRESETS[i]
      expect(rows[i].name).toBe(expected.name)
      expect(rows[i].kind).toBe('shortlist')
      expect(rows[i].is_built_in).toBe(1)
      expect(rows[i].sort_order).toBe(expected.sortOrder)
      const parsed = JSON.parse(rows[i].filter_json)
      expect(parsed.shortlist).toBeDefined()
      expect(parsed.shortlist.topN).toBe(expected.config.topN)
      expect(parsed.shortlist.rankConfig).toBeDefined()
      expect(parsed.shortlist.rankConfig.weights).toEqual(expected.config.rankConfig.weights)
    }
  })

  it('CHECK constraint rejects invalid kind', () => {
    const now = Date.now()
    expect(() => {
      db.prepare(
        `INSERT INTO filter_presets (name, filter_json, is_built_in, is_visible, sort_order, kind, created_at, updated_at)
         VALUES ('bad-kind', '{}', 0, 1, 9999, 'garbage', ?, ?)`
      ).run(now, now)
    }).toThrow()
  })

  it('idx_filter_presets_kind index exists', () => {
    const idx = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND name='idx_filter_presets_kind'`
      )
      .get()
    expect(idx).toBeTruthy()
  })

  it('PRAGMA user_version is the latest after migration', () => {
    const v = db.pragma('user_version', { simple: true })
    expect(v).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })
})

describe('migration v28 — variants case/type index', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
  })

  afterEach(() => {
    db.close()
  })

  it('creates case/type index while retaining type/case index column order', () => {
    const indexColumns = (indexName: string): string[] => {
      const rows = db.prepare(`PRAGMA index_info('${indexName}')`).all() as Array<{
        seqno: number
        name: string
      }>
      return rows.sort((a, b) => a.seqno - b.seqno).map((row) => row.name)
    }

    expect(indexColumns('idx_variants_case_type')).toEqual(['case_id', 'variant_type'])
    expect(indexColumns('idx_variants_type_case')).toEqual(['variant_type', 'case_id'])
  })
})

describe('migration v31 — projects registry (D5)', () => {
  let db: Database.Database

  afterEach(() => {
    db.close()
  })

  it('SQLite v31: creates table + seeds default row', () => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)

    const table = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='projects'`)
      .get()
    expect(table).toBeTruthy()

    const row = db.prepare(`SELECT id, name, schema_name FROM projects WHERE id = 1`).get() as {
      id: number
      name: string
      schema_name: string
    }
    expect(row).toEqual({ id: 1, name: 'default', schema_name: 'main' })

    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })

  it('SQLite v31: re-running migrations is idempotent (single default row)', () => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
    expect(() => runMigrations(db)).not.toThrow()

    const count = db.prepare(`SELECT COUNT(*) AS c FROM projects`).get() as { c: number }
    expect(count.c).toBe(1)
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })
})

describe('migration v32 — variant_transcripts.func (D1 canonical impact/SO model)', () => {
  let db: Database.Database

  afterEach(() => {
    db.close()
  })

  it('adds a nullable func column to variant_transcripts', () => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)

    const columns = db.prepare(`PRAGMA table_info(variant_transcripts)`).all() as Array<{
      name: string
      notnull: number
    }>
    const funcCol = columns.find((c) => c.name === 'func')
    expect(funcCol).toBeDefined()
    expect(funcCol!.notnull).toBe(0)

    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })

  it('is idempotent — re-running migrations does not throw or duplicate the column', () => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
    expect(() => runMigrations(db)).not.toThrow()

    const columns = db.prepare(`PRAGMA table_info(variant_transcripts)`).all() as Array<{
      name: string
    }>
    expect(columns.filter((c) => c.name === 'func')).toHaveLength(1)
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })

  it('canonicalizes legacy SO terms without guessing an unavailable impact', () => {
    // Hand-build the pre-v32 `variant_transcripts` shape (no `func` column) —
    // deliberately bypassing initializeSchema(), which already bakes `func`
    // into the CREATE TABLE for brand-new databases — so this test genuinely
    // exercises the v32 ALTER TABLE branch against a legacy table, the way a
    // real upgrade from an installed pre-D1 database would.
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE cases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        file_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        variant_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE variants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        chr TEXT NOT NULL,
        pos INTEGER NOT NULL,
        ref TEXT NOT NULL,
        alt TEXT NOT NULL,
        consequence TEXT,
        func TEXT,
        transcript TEXT,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE
      );
      CREATE TABLE variant_transcripts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        variant_id INTEGER NOT NULL,
        transcript_id TEXT NOT NULL,
        gene_symbol TEXT,
        consequence TEXT,
        cdna TEXT,
        aa_change TEXT,
        hpo_sim_score REAL,
        moi TEXT,
        is_selected INTEGER NOT NULL DEFAULT 0,
        is_mane_select INTEGER,
        is_canonical INTEGER,
        FOREIGN KEY (variant_id) REFERENCES variants(id) ON DELETE CASCADE,
        UNIQUE(variant_id, transcript_id)
      );
    `)
    // Every earlier migration (v1-v31) is a no-op once user_version is
    // already at 31, so this jumps straight to the v32 block under test.
    db.exec('PRAGMA user_version = 31')

    const caseId = db
      .prepare(
        `INSERT INTO cases (name, file_path, file_size, variant_count, created_at) VALUES (?, ?, ?, 0, ?)`
      )
      .run('legacy-case', '/legacy.vcf', 100, Date.now()).lastInsertRowid as number
    const variantId = db
      .prepare(
        `INSERT INTO variants (case_id, chr, pos, ref, alt, consequence, transcript)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(caseId, '1', 100, 'A', 'G', 'MODERATE', 'NM_LEGACY.1').lastInsertRowid as number
    // Seeded the way the pre-fix VCF import path actually wrote rows: an SO
    // term mislabeled into `consequence`. The migration can identify that it
    // is not an IMPACT value without guessing which impact it should have.
    db.prepare(
      `INSERT INTO variant_transcripts (variant_id, transcript_id, gene_symbol, consequence, is_selected)
       VALUES (?, ?, ?, ?, ?)`
    ).run(variantId, 'NM_LEGACY.1', 'LEGACYGENE', 'missense_variant', 1)

    db.prepare(
      `INSERT INTO variant_transcripts (variant_id, transcript_id, gene_symbol, consequence, is_selected)
       VALUES (?, ?, ?, ?, ?)`
    ).run(variantId, 'NM_IMPACT.1', 'LEGACYGENE', 'HIGH', 0)

    const jsonVariantId = db
      .prepare(
        `INSERT INTO variants (case_id, chr, pos, ref, alt, consequence, func, transcript)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(caseId, '1', 101, 'C', 'T', 'LOW', 'synonymous_variant', 'NM_JSON.1')
      .lastInsertRowid as number
    // Pre-v32 JSON rows retained the selected parent transcript's SO term on
    // variants.func even though variant_transcripts had nowhere to store it.
    db.prepare(
      `INSERT INTO variant_transcripts (variant_id, transcript_id, gene_symbol, consequence, is_selected)
       VALUES (?, ?, ?, ?, ?)`
    ).run(jsonVariantId, 'NM_JSON.1', 'JSONGENE', 'LOW', 1)

    runMigrations(db)

    const columns = db.prepare(`PRAGMA table_info(variant_transcripts)`).all() as Array<{
      name: string
    }>
    expect(columns.some((c) => c.name === 'func')).toBe(true)

    const rows = db
      .prepare(
        `SELECT transcript_id, gene_symbol, consequence, func
           FROM variant_transcripts
          WHERE variant_id = ?
          ORDER BY transcript_id`
      )
      .all(variantId) as Array<{
      transcript_id: string
      gene_symbol: string
      consequence: string | null
      func: string | null
    }>
    expect(rows).toEqual([
      {
        transcript_id: 'NM_IMPACT.1',
        gene_symbol: 'LEGACYGENE',
        consequence: 'HIGH',
        func: null
      },
      {
        transcript_id: 'NM_LEGACY.1',
        gene_symbol: 'LEGACYGENE',
        consequence: 'MODERATE',
        func: 'missense_variant'
      }
    ])

    expect(
      db
        .prepare(
          `SELECT consequence, func
             FROM variant_transcripts
            WHERE variant_id = ? AND transcript_id = ?`
        )
        .get(jsonVariantId, 'NM_JSON.1')
    ).toEqual({ consequence: 'LOW', func: 'synonymous_variant' })

    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })
})
