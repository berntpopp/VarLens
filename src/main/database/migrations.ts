/**
 * Database migrations for Varlens
 *
 * Uses PRAGMA user_version to track schema version and apply migrations atomically.
 * Migrations are idempotent and safe for both plaintext and encrypted databases.
 */

import type Database from 'better-sqlite3-multiple-ciphers'
import { CLINICAL_METRICS } from './clinical-metrics'
import { caseDependents } from './case-dependents'
import {
  BUILT_IN_PRESETS,
  BUILT_IN_PRESET_RENAMES_V53,
  RARE_NOT_RECURRENT_PRESET_NAME
} from '../../shared/config/filter-presets.config'
import { BUILT_IN_SHORTLIST_PRESETS } from './built-in-shortlist-presets'
import { EVIDENCE_BETA_PRESET, evidenceBetaFilterJson } from './evidence-ranking-preset'
import { createChrRankIndexes } from './chr-rank-indexes'
import { migrateCohortChrOrderIndex } from './cohort-chr-order-index'
import { migrateUserRoles } from './user-roles-migration'
import { migrateCohortKeysetIndex } from './cohort-keyset-index'
import { migrateSeverityRanks } from './severity-rank-migration'
import { backupBeforeMigrations, migrateContigNaming } from './contig-naming-migration'
import { repairSummaryKeys } from './summary-key-repair'
import { migrateAnnotationBuildKey } from './annotation-build-key-migration'
import { migrateAlleleTrim } from './allele-trim-migration'
import { migrateNumericText } from './numeric-text-migration'
import { dropRedundantIndexes } from './redundant-index-migration'
import { migrateVariantTermsFts } from './fts-trigger-management'
import { acmgLabelCaseSql, acmgRankCaseSql } from '../../shared/config/severity.config'
import { migrateSequenceEnds } from './sequence-end-migration'
import { migrateCompoundHetIndex } from './compound-het-index-migration'
import { RECOUNT_UNIQUE_VARIANTS_SQL } from '../../shared/sql/cohort-summary-rebuild'
import { DEFAULT_TAGS } from '../../shared/config/default-tags.config'

/** Schema version a fully migrated SQLite database reports in PRAGMA user_version. */
export const LATEST_SQLITE_SCHEMA_VERSION = 65

/**
 * Run schema migrations based on PRAGMA user_version
 *
 * IMPORTANT: This function must be called AFTER PRAGMA key is issued for encrypted databases.
 * The encryption key must be set before any database operations, including version checks.
 *
 * Version history:
 * - 0 (implicit): Initial v0.3.0 schema (cases, variants, FTS)
 * - 1: Mark existing v0.3.0 databases
 * - 2: v0.4.0 annotation tables (tags, cohorts, HPO terms, case metadata)
 * - 3: v0.4.0 schema fix (move starred/ACMG to per-case annotations)
 * - 4: v0.15.0 add sex column to case_metadata
 * - 5: v0.16.0 performance indexes
 * - 6: v0.17.0 case comments and metrics tables
 * - 7: v0.18.0 audit trail table
 * - 8: v0.20.0 add age and date_of_birth to case_metadata
 * - 9: v0.21.0 case_data_info table (import provenance, platform, pre-filtering)
 * - 10: v0.21.0 gene_lists and gene_list_items tables (curated reusable gene lists)
 * - 11: v0.21.0 remove non-clinical predefined metrics (genetics, QC, variant stats)
 * - 15: Filter presets table with built-in preset seeding
 * - 16: Rework built-in presets to clinical combo presets
 * - 17: Performance indexes for tag/star/ACMG filter queries
 * - 18: Composite index on variant_annotations for coordinate lookups
 * - 19: panels, panel_genes, case_active_panels + cases.genome_build
 * - 20: variant_frequency table for internal AF tracking (#106)
 * - 21: analysis_groups + analysis_group_members for family/trio support (#107)
 * - 22: Cross-case variant coordinate index for trio inheritance queries (#107)
 * - 23: VCF import columns on variants + cases (#42)
 * - 24: Normalize ACMG classification labels to ClinVar sentence case
 * - 25: Multi-variant type support (SV/CNV/STR extension tables, case_import_files)
 * - 26: v0.55.0 FTS5 virtual tables for variant_sv + variant_str (multi-variant filter/sort/search)
 * - 27: filter_presets.kind discriminator + built-in shortlist preset seeds (unified Shortlist tab)
 * - 28: idx_variants_case_type for case_id-first cohort scans
 * - 29: covering index on variants(chr, pos, ref, alt)
 * - 30: end_pos on cohort_variant_summary for SV/CNV interval-overlap
 * - 31: projects registry
 * - 32: variant_transcripts.func — canonical transcript impact/SO model (D1)
 * - 33: chr-rank expression indexes for natural chromosome order (chr-rank-indexes.ts)
 * - 34: reserved (unused)
 * - 35: backfill case_data_info rows the worker import path failed to write
 * - 36: viewer / analyst / admin roles (users table rebuild; `user` → `analyst`)
 * - 37: cohort keyset index idx_cvs_carrier_keyset (cohort-keyset-index.ts)
 * - 38: drop idx_cvs_cohort_freq — cohort frequency is derived at read time
 * - 39: cohort_summary_meta.unique_variant_count — exact counter for the cohort tile (#460)
 * - 40: cases.import_status
 * - 41: impact_rank / clinvar_rank on variants and the cohort summary (#469)
 * - 42: cohort summary het/hom counts follow the shared genotype classes (mirrors PG 0026)
 * - 43: cohort summary resolves a case's conflicting duplicate calls by dosage (mirrors PG 0027)
 * - 44: delete the rows (comments, tags, links …) the import worker left of replaced cases
 * - 45: built-in filter preset "Rare, not recurrent" (carrier cap, #455; mirrors PG 0028)
 * - 46: no-call rows are not carriers in the cohort summary (mirrors PG 0029)
 * - 47: chromosome names in each build's reference form (contig-naming-migration.ts; PG 0030)
 * - 50: decode VEP's %3D / %3B escapes in stored cdna / aa_change (#547; mirrors PG 0033)
 * - 51: drop variant_frequency (#595) and idx_variants_coords (#564), recount variant_count (#560)
 * - 52: variant_annotations keyed by genome build (#577; annotation-build-key-migration.ts)
 * - 53: built-in filter presets named by clinical question (#570; mirrors PG 0036)
 * - 54: sv_type / sv_length on the cohort summary (#573; mirrors PG 0037)
 * - 55: default tags (#125; mirrors PG 0038)
 * - 56: variants.ps, the VCF phase set id (#586; mirrors PG 0039)
 * - 57: trim pre-#587 rows to minimal alleles, merging global annotations (#587; mirrors PG 0040)
 * - 58: case_hpo_terms.excluded / key, Phenopackets term status (#600; mirrors PG 0041)
 * - 59: case_phenotype_scores / case_phenotype_state, stored phenotype column (#600; mirrors PG 0042)
 * - 60: drop six indexes that are prefixes of others (redundant-index-migration.ts)
 * - 61: missing numbers of JSON imports stored as text become NULL (numeric-text-migration.ts)
 * - 63: end_pos of variants with several reference bases (#744; mirrors PG 0044)
 * - 64: variant_terms_fts, the search index of consequence terms and transcripts
 * - 65: compound_het_slots / _carriers, the cohort's compound-het index (mirrors PG 0046)
 *
 * @param db - better-sqlite3-multiple-ciphers Database instance
 */
export function runMigrations(db: Database.Database): void {
  const result = db.prepare('PRAGMA user_version').get() as { user_version: number }
  const currentVersion = result.user_version

  // Before anything changes: the file the previous release can open (v47 rewrites data).
  backupBeforeMigrations(db, currentVersion)

  // v0.3.0 baseline - existing databases have no version set
  if (currentVersion < 1) {
    // Mark existing v0.3.0 schema as version 1
    db.exec('PRAGMA user_version = 1')
  }

  // v0.4.0 annotation tables
  if (currentVersion < 2) {
    db.exec(`
      -- Global variant annotations (keyed by chr:pos:ref:alt)
      CREATE TABLE IF NOT EXISTS variant_annotations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chr TEXT NOT NULL,
        pos INTEGER NOT NULL,
        ref TEXT NOT NULL,
        alt TEXT NOT NULL,
        global_comment TEXT,
        starred INTEGER NOT NULL DEFAULT 0,
        acmg_classification TEXT,
        acmg_evidence TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(chr, pos, ref, alt)
      );

      CREATE INDEX IF NOT EXISTS idx_variant_annotations_coords
        ON variant_annotations(chr, pos, ref, alt);

      CREATE INDEX IF NOT EXISTS idx_variant_annotations_starred
        ON variant_annotations(starred) WHERE starred = 1;

      -- Per-case variant annotations
      CREATE TABLE IF NOT EXISTS case_variant_annotations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        per_case_comment TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE,
        FOREIGN KEY (variant_id) REFERENCES variants(id) ON DELETE CASCADE,
        UNIQUE(case_id, variant_id)
      );

      CREATE INDEX IF NOT EXISTS idx_case_variant_annotations_case
        ON case_variant_annotations(case_id);

      CREATE INDEX IF NOT EXISTS idx_case_variant_annotations_variant
        ON case_variant_annotations(variant_id);

      -- Case metadata (status and notes)
      CREATE TABLE IF NOT EXISTS case_metadata (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        affected_status TEXT,
        notes TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE,
        UNIQUE(case_id)
      );

      CREATE INDEX IF NOT EXISTS idx_case_metadata_case
        ON case_metadata(case_id);

      -- Cohort groups
      CREATE TABLE IF NOT EXISTS cohort_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        created_at INTEGER NOT NULL
      );

      -- Case-cohort junction table
      CREATE TABLE IF NOT EXISTS case_cohort_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        cohort_id INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE,
        FOREIGN KEY (cohort_id) REFERENCES cohort_groups(id) ON DELETE CASCADE,
        UNIQUE(case_id, cohort_id)
      );

      CREATE INDEX IF NOT EXISTS idx_case_cohort_links_case
        ON case_cohort_links(case_id);

      CREATE INDEX IF NOT EXISTS idx_case_cohort_links_cohort
        ON case_cohort_links(cohort_id);

      -- API cache for VEP/HPO responses
      CREATE TABLE IF NOT EXISTS api_cache (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cache_key TEXT NOT NULL UNIQUE,
        response_data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_api_cache_key
        ON api_cache(cache_key);

      CREATE INDEX IF NOT EXISTS idx_api_cache_expires
        ON api_cache(expires_at);

      -- Custom tags
      CREATE TABLE IF NOT EXISTS tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        color TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      -- Per-case tag assignments
      CREATE TABLE IF NOT EXISTS variant_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        variant_id INTEGER NOT NULL,
        tag_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE,
        FOREIGN KEY (variant_id) REFERENCES variants(id) ON DELETE CASCADE,
        FOREIGN KEY (tag_id) REFERENCES tags(id) ON DELETE CASCADE,
        UNIQUE(case_id, variant_id, tag_id)
      );

      CREATE INDEX IF NOT EXISTS idx_variant_tags_case
        ON variant_tags(case_id);

      CREATE INDEX IF NOT EXISTS idx_variant_tags_variant
        ON variant_tags(variant_id);

      CREATE INDEX IF NOT EXISTS idx_variant_tags_tag
        ON variant_tags(tag_id);

      -- HPO term assignments to cases
      CREATE TABLE IF NOT EXISTS case_hpo_terms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        hpo_id TEXT NOT NULL,
        hpo_label TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE,
        UNIQUE(case_id, hpo_id)
      );

      CREATE INDEX IF NOT EXISTS idx_case_hpo_terms_case
        ON case_hpo_terms(case_id);

      CREATE INDEX IF NOT EXISTS idx_case_hpo_terms_hpo
        ON case_hpo_terms(hpo_id);
    `)

    // Update version to 2
    db.exec('PRAGMA user_version = 2')
  }

  // v0.4.0 schema fix: Move starred and ACMG to per-case
  if (currentVersion < 3) {
    // Each ALTER autocommits, so a kill before `user_version = 3` replays this
    // over columns that already exist: add only the missing ones.
    const cvaCols3 = new Set(
      (db.pragma('table_info(case_variant_annotations)') as Array<{ name: string }>).map(
        (c) => c.name
      )
    )
    for (const [name, type] of [
      ['starred', 'INTEGER NOT NULL DEFAULT 0'],
      ['acmg_classification', 'TEXT'],
      ['acmg_evidence', 'TEXT']
    ]) {
      if (!cvaCols3.has(name)) {
        db.exec(`ALTER TABLE case_variant_annotations ADD COLUMN ${name} ${type}`)
      }
    }
    db.exec(`
      -- Create index for starred filter
      CREATE INDEX IF NOT EXISTS idx_case_variant_annotations_starred
        ON case_variant_annotations(starred) WHERE starred = 1;
    `)

    // Update version to 3
    db.exec('PRAGMA user_version = 3')
  }

  // v0.15.0: Add sex column to case_metadata
  if (currentVersion < 4) {
    // Check if column already exists (safety for partial migrations)
    const columns = db.prepare('PRAGMA table_info(case_metadata)').all() as { name: string }[]
    const hasSex = columns.some((c) => c.name === 'sex')

    if (!hasSex) {
      db.exec(`ALTER TABLE case_metadata ADD COLUMN sex TEXT DEFAULT 'unknown'`)
    }

    db.exec('PRAGMA user_version = 4')
  }

  // v0.16.0: Performance indexes
  if (currentVersion < 5) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_variants_filter_covering
        ON variants(case_id, consequence, func, clinvar);

      CREATE INDEX IF NOT EXISTS idx_variants_case_coords
        ON variants(case_id, chr, pos, ref, alt);

      CREATE INDEX IF NOT EXISTS idx_variants_gene_notnull
        ON variants(gene_symbol) WHERE gene_symbol IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_variant_annotations_acmg
        ON variant_annotations(acmg_classification) WHERE acmg_classification IS NOT NULL;
    `)
    db.exec('PRAGMA user_version = 5')
  }

  // v0.17.0: Add case comments and metrics tables
  if (currentVersion < 6) {
    db.exec(`
      -- Case comments (timestamped, categorized)
      CREATE TABLE IF NOT EXISTS case_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_case_comments_case_created
        ON case_comments(case_id, created_at);

      CREATE INDEX IF NOT EXISTS idx_case_comments_case_category
        ON case_comments(case_id, category);

      -- Metric definitions (predefined + user-created catalog)
      CREATE TABLE IF NOT EXISTS metric_definitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        value_type TEXT NOT NULL,
        unit TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL,
        is_predefined INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      -- Case metric values (EAV pattern with typed columns)
      CREATE TABLE IF NOT EXISTS case_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        metric_id INTEGER NOT NULL,
        numeric_value REAL,
        text_value TEXT,
        date_value TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE,
        FOREIGN KEY (metric_id) REFERENCES metric_definitions(id) ON DELETE CASCADE,
        UNIQUE(case_id, metric_id)
      );

      CREATE INDEX IF NOT EXISTS idx_case_metrics_case
        ON case_metrics(case_id);

      CREATE INDEX IF NOT EXISTS idx_case_metrics_metric
        ON case_metrics(metric_id);
    `)

    // Seed predefined metric definitions
    const now = Date.now()
    const insertMetric = db.prepare(
      'INSERT OR IGNORE INTO metric_definitions (name, value_type, unit, category, is_predefined, created_at) VALUES (?, ?, ?, ?, 1, ?)'
    )

    const seedTransaction = db.transaction(() => {
      for (const metric of CLINICAL_METRICS) {
        insertMetric.run(metric.name, metric.value_type, metric.unit, metric.category, now)
      }
    })
    seedTransaction()

    db.exec('PRAGMA user_version = 6')
  }

  // Version 6 → 7: Audit trail table (issue #39)
  if (currentVersion < 7) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        action_type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        user_name TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_log_entity_key
        ON audit_log(entity_key);

      CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp
        ON audit_log(timestamp);

      CREATE INDEX IF NOT EXISTS idx_audit_log_action_type
        ON audit_log(action_type);
    `)

    db.exec('PRAGMA user_version = 7')
  }

  // Version 7 → 8: Add age and date_of_birth to case_metadata (gene burden analysis)
  if (currentVersion < 8) {
    const columns = db.prepare('PRAGMA table_info(case_metadata)').all() as { name: string }[]
    const hasAge = columns.some((c) => c.name === 'age')
    const hasDob = columns.some((c) => c.name === 'date_of_birth')

    if (!hasAge) {
      db.exec(`ALTER TABLE case_metadata ADD COLUMN age REAL`)
    }
    if (!hasDob) {
      db.exec(`ALTER TABLE case_metadata ADD COLUMN date_of_birth TEXT`)
    }

    db.exec('PRAGMA user_version = 8')
  }

  // Version 8 → 9: Case data info table (import provenance, platform, pre-filtering)
  if (currentVersion < 9) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS case_data_info (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL UNIQUE,
        import_file_name TEXT,
        import_file_type TEXT,
        platform TEXT,
        platform_details TEXT,
        af_filter TEXT,
        gene_list_filter TEXT,
        region_filter TEXT,
        quality_filter TEXT,
        data_notes TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_case_data_info_case
        ON case_data_info(case_id);

      -- External IDs: user-defined key-value pairs for cross-referencing
      CREATE TABLE IF NOT EXISTS case_external_ids (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        id_type TEXT NOT NULL,
        id_value TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE,
        UNIQUE(case_id, id_type)
      );

      CREATE INDEX IF NOT EXISTS idx_case_external_ids_case
        ON case_external_ids(case_id);
    `)

    // Auto-populate for existing cases from cases.file_path
    const existingCases = db.prepare('SELECT id, file_path, created_at FROM cases').all() as Array<{
      id: number
      file_path: string
      created_at: number
    }>

    const insertInfo = db.prepare(
      'INSERT OR IGNORE INTO case_data_info (case_id, import_file_name, created_at, updated_at) VALUES (?, ?, ?, ?)'
    )
    const now = Date.now()
    for (const c of existingCases) {
      // Extract basename from file_path
      const parts = c.file_path.split(/[/\\]/)
      const fileName = parts[parts.length - 1] || c.file_path
      insertInfo.run(c.id, fileName, c.created_at || now, now)
    }

    db.exec('PRAGMA user_version = 9')
  }

  // Version 9 → 10: Curated gene lists and BED region files
  if (currentVersion < 10) {
    db.exec(`
      -- Reusable gene lists
      CREATE TABLE IF NOT EXISTS gene_lists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gene_list_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        gene_list_id INTEGER NOT NULL,
        gene_symbol TEXT NOT NULL,
        FOREIGN KEY (gene_list_id) REFERENCES gene_lists(id) ON DELETE CASCADE,
        UNIQUE(gene_list_id, gene_symbol)
      );

      CREATE INDEX IF NOT EXISTS idx_gene_list_items_list
        ON gene_list_items(gene_list_id);

      -- BED region files (stored content)
      CREATE TABLE IF NOT EXISTS region_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        region_count INTEGER NOT NULL DEFAULT 0,
        total_bases INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS region_file_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        region_file_id INTEGER NOT NULL,
        chr TEXT NOT NULL,
        start_pos INTEGER NOT NULL,
        end_pos INTEGER NOT NULL,
        label TEXT,
        FOREIGN KEY (region_file_id) REFERENCES region_files(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_region_file_entries_file
        ON region_file_entries(region_file_id);
    `)

    // Add columns to case_data_info idempotently (guard against partial migrations)
    const dataInfoCols = db.prepare('PRAGMA table_info(case_data_info)').all() as { name: string }[]
    if (!dataInfoCols.some((c) => c.name === 'gene_list_id')) {
      db.exec(
        'ALTER TABLE case_data_info ADD COLUMN gene_list_id INTEGER REFERENCES gene_lists(id) ON DELETE SET NULL'
      )
    }
    if (!dataInfoCols.some((c) => c.name === 'region_file_id')) {
      db.exec(
        'ALTER TABLE case_data_info ADD COLUMN region_file_id INTEGER REFERENCES region_files(id) ON DELETE SET NULL'
      )
    }

    db.exec('PRAGMA user_version = 10')
  }

  // ── Migration v11: Remove non-clinical predefined metrics ──
  if (currentVersion < 11) {
    // Remove genetics/genomics metrics and other non-clinical entries
    // that don't belong in a clinical lab metrics catalog.
    // Only deletes predefined entries (is_predefined = 1) that have no user data.
    // Comprehensive list: genetics/genomics, variant stats, bioinformatics QC,
    // redundant demographics (DOB now in overview), and non-clinical scores.
    const removableMetrics = [
      // Genetics / Genomics
      'Diagnostic Yield',
      'Karyotype',
      'ACMG Classification',
      'ACMG Pathogenic Count',
      'ACMG Likely Pathogenic Count',
      'ACMG VUS Count',
      // Variant statistics (computable from data)
      'SNV Count',
      'Indel Count',
      'Total Variant Count',
      'HPO Term Count',
      'Ti/Tv Ratio',
      // Bioinformatics QC
      'Mean Coverage',
      'Median Coverage',
      'Coverage at 10x',
      'Coverage at 20x',
      'Coverage at 30x',
      'Percent Bases Above 10x',
      'Percent Bases Above 20x',
      'Percent Bases Above 30x',
      'Mean Insert Size',
      'Duplication Rate',
      'Mapping Rate',
      'GC Content',
      'Total Reads',
      'Mapped Reads',
      'On-Target Rate',
      'Uniformity of Coverage',
      // Redundant (now in Overview tab)
      'Date of Birth',
      // Non-clinical scores
      'APGAR Score (1 min)',
      'APGAR Score (5 min)',
      'Glasgow Coma Scale (GCS)',
      'Pain Score (VAS)',
      'Family History'
    ]

    const deleteUnused = db.prepare(
      `DELETE FROM metric_definitions
       WHERE name = ? AND is_predefined = 1
       AND id NOT IN (SELECT metric_id FROM case_metrics)`
    )

    const cleanupTransaction = db.transaction(() => {
      for (const name of removableMetrics) {
        deleteUnused.run(name)
      }
    })
    cleanupTransaction()

    db.exec('PRAGMA user_version = 11')
  }

  // ── Migration v12: Users and database_settings tables ──
  if (currentVersion < 12) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin', 'user')),
        is_active INTEGER NOT NULL DEFAULT 1,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        failed_login_count INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT,
        password_changed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_by INTEGER REFERENCES users(id),
        updated_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_users_username
        ON users(username);

      CREATE TABLE IF NOT EXISTS database_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)

    db.exec('PRAGMA user_version = 12')
  }

  // ── Migration v13: Cohort summary tables (issue #33) ──
  if (currentVersion < 13) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cohort_variant_summary (
        chr TEXT NOT NULL,
        pos INTEGER NOT NULL,
        ref TEXT NOT NULL,
        alt TEXT NOT NULL,
        gene_symbol TEXT,
        cdna TEXT,
        aa_change TEXT,
        consequence TEXT,
        func TEXT,
        clinvar TEXT,
        gnomad_af REAL,
        cadd REAL,
        transcript TEXT,
        omim_mim_number TEXT,
        carrier_count INTEGER NOT NULL,
        het_count INTEGER NOT NULL,
        hom_count INTEGER NOT NULL,
        variant_key TEXT NOT NULL,
        PRIMARY KEY (chr, pos, ref, alt)
      );

      CREATE INDEX IF NOT EXISTS idx_cvs_gene ON cohort_variant_summary(gene_symbol);
      CREATE INDEX IF NOT EXISTS idx_cvs_carrier ON cohort_variant_summary(carrier_count);
      CREATE INDEX IF NOT EXISTS idx_cvs_filters ON cohort_variant_summary(gnomad_af, cadd);
      CREATE INDEX IF NOT EXISTS idx_cvs_consequence ON cohort_variant_summary(consequence);

      CREATE TABLE IF NOT EXISTS gene_burden_summary (
        gene_symbol TEXT PRIMARY KEY,
        variant_count INTEGER NOT NULL,
        unique_variant_count INTEGER NOT NULL,
        affected_case_count INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_gbs_affected
        ON gene_burden_summary(affected_case_count DESC);

      CREATE TABLE IF NOT EXISTS cohort_summary_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)

    db.exec('PRAGMA user_version = 13')
  }

  // ── Migration v14: Cohort performance optimization ──
  if (currentVersion < 14) {
    // Denormalized annotation flags (idempotent — check before adding)
    const cvsCols = db.prepare('PRAGMA table_info(cohort_variant_summary)').all() as {
      name: string
    }[]
    const cvsColNames = new Set(cvsCols.map((c) => c.name))
    if (!cvsColNames.has('has_star')) {
      db.exec('ALTER TABLE cohort_variant_summary ADD COLUMN has_star INTEGER NOT NULL DEFAULT 0')
    }
    if (!cvsColNames.has('has_comment')) {
      db.exec(
        'ALTER TABLE cohort_variant_summary ADD COLUMN has_comment INTEGER NOT NULL DEFAULT 0'
      )
    }
    if (!cvsColNames.has('acmg_best')) {
      db.exec('ALTER TABLE cohort_variant_summary ADD COLUMN acmg_best TEXT')
    }
    if (!cvsColNames.has('cohort_frequency')) {
      db.exec('ALTER TABLE cohort_variant_summary ADD COLUMN cohort_frequency REAL')
    }

    // Index for frequency filter
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cvs_cohort_freq
        ON cohort_variant_summary(cohort_frequency);
    `)

    // Backfill cohort_frequency for existing rows (skip if already populated)
    const needsBackfill = db
      .prepare(
        'SELECT 1 FROM cohort_variant_summary WHERE cohort_frequency IS NULL AND carrier_count > 0 LIMIT 1'
      )
      .get()
    if (needsBackfill !== undefined) {
      db.exec(`
        UPDATE cohort_variant_summary
        SET cohort_frequency = CAST(carrier_count AS REAL) / NULLIF((SELECT COUNT(*) FROM cases), 0)
        WHERE cohort_frequency IS NULL;
      `)
    }

    // Mark stale to trigger full rebuild (populates annotation flags)
    db.exec(`
      INSERT OR REPLACE INTO cohort_summary_meta (key, value)
      VALUES ('is_stale', '1');
    `)

    // ── AFTER triggers: keep has_star, has_comment, acmg_best in sync ──

    // Helper: the UPDATE body that recomputes flags from both annotation tables.
    // Parameterized by the column prefix used to identify the variant (NEW or OLD).

    // --- variant_annotations triggers ---

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_va_after_insert
      AFTER INSERT ON variant_annotations
      FOR EACH ROW
      BEGIN
        UPDATE cohort_variant_summary SET
          has_star = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = NEW.chr AND va.pos = NEW.pos AND va.ref = NEW.ref AND va.alt = NEW.alt AND va.starred = 1
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = NEW.chr AND v.pos = NEW.pos AND v.ref = NEW.ref AND v.alt = NEW.alt AND cva.starred = 1
            ) THEN 1 ELSE 0 END
          ),
          has_comment = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = NEW.chr AND va.pos = NEW.pos AND va.ref = NEW.ref AND va.alt = NEW.alt
              AND va.global_comment IS NOT NULL AND va.global_comment != ''
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = NEW.chr AND v.pos = NEW.pos AND v.ref = NEW.ref AND v.alt = NEW.alt
              AND cva.per_case_comment IS NOT NULL AND cva.per_case_comment != ''
            ) THEN 1 ELSE 0 END
          ),
          acmg_best = (
            SELECT ${acmgLabelCaseSql('MAX(rank)')}
            FROM (
              SELECT ${acmgRankCaseSql('va.acmg_classification')} AS rank
              FROM variant_annotations va
              WHERE va.chr = NEW.chr AND va.pos = NEW.pos AND va.ref = NEW.ref AND va.alt = NEW.alt
              AND va.acmg_classification IS NOT NULL
              UNION ALL
              SELECT ${acmgRankCaseSql('cva.acmg_classification')}
              FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = NEW.chr AND v.pos = NEW.pos AND v.ref = NEW.ref AND v.alt = NEW.alt
              AND cva.acmg_classification IS NOT NULL
            )
          )
        WHERE chr = NEW.chr AND pos = NEW.pos AND ref = NEW.ref AND alt = NEW.alt;
      END
    `)

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_va_after_update
      AFTER UPDATE ON variant_annotations
      FOR EACH ROW
      WHEN OLD.starred != NEW.starred
        OR OLD.global_comment IS NOT NEW.global_comment
        OR OLD.acmg_classification IS NOT NEW.acmg_classification
      BEGIN
        UPDATE cohort_variant_summary SET
          has_star = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = NEW.chr AND va.pos = NEW.pos AND va.ref = NEW.ref AND va.alt = NEW.alt AND va.starred = 1
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = NEW.chr AND v.pos = NEW.pos AND v.ref = NEW.ref AND v.alt = NEW.alt AND cva.starred = 1
            ) THEN 1 ELSE 0 END
          ),
          has_comment = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = NEW.chr AND va.pos = NEW.pos AND va.ref = NEW.ref AND va.alt = NEW.alt
              AND va.global_comment IS NOT NULL AND va.global_comment != ''
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = NEW.chr AND v.pos = NEW.pos AND v.ref = NEW.ref AND v.alt = NEW.alt
              AND cva.per_case_comment IS NOT NULL AND cva.per_case_comment != ''
            ) THEN 1 ELSE 0 END
          ),
          acmg_best = (
            SELECT ${acmgLabelCaseSql('MAX(rank)')}
            FROM (
              SELECT ${acmgRankCaseSql('va.acmg_classification')} AS rank
              FROM variant_annotations va
              WHERE va.chr = NEW.chr AND va.pos = NEW.pos AND va.ref = NEW.ref AND va.alt = NEW.alt
              AND va.acmg_classification IS NOT NULL
              UNION ALL
              SELECT ${acmgRankCaseSql('cva.acmg_classification')}
              FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = NEW.chr AND v.pos = NEW.pos AND v.ref = NEW.ref AND v.alt = NEW.alt
              AND cva.acmg_classification IS NOT NULL
            )
          )
        WHERE chr = NEW.chr AND pos = NEW.pos AND ref = NEW.ref AND alt = NEW.alt;
      END
    `)

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_va_after_delete
      AFTER DELETE ON variant_annotations
      FOR EACH ROW
      BEGIN
        UPDATE cohort_variant_summary SET
          has_star = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = OLD.chr AND va.pos = OLD.pos AND va.ref = OLD.ref AND va.alt = OLD.alt AND va.starred = 1
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = OLD.chr AND v.pos = OLD.pos AND v.ref = OLD.ref AND v.alt = OLD.alt AND cva.starred = 1
            ) THEN 1 ELSE 0 END
          ),
          has_comment = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = OLD.chr AND va.pos = OLD.pos AND va.ref = OLD.ref AND va.alt = OLD.alt
              AND va.global_comment IS NOT NULL AND va.global_comment != ''
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = OLD.chr AND v.pos = OLD.pos AND v.ref = OLD.ref AND v.alt = OLD.alt
              AND cva.per_case_comment IS NOT NULL AND cva.per_case_comment != ''
            ) THEN 1 ELSE 0 END
          ),
          acmg_best = (
            SELECT ${acmgLabelCaseSql('MAX(rank)')}
            FROM (
              SELECT ${acmgRankCaseSql('va.acmg_classification')} AS rank
              FROM variant_annotations va
              WHERE va.chr = OLD.chr AND va.pos = OLD.pos AND va.ref = OLD.ref AND va.alt = OLD.alt
              AND va.acmg_classification IS NOT NULL
              UNION ALL
              SELECT ${acmgRankCaseSql('cva.acmg_classification')}
              FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = OLD.chr AND v.pos = OLD.pos AND v.ref = OLD.ref AND v.alt = OLD.alt
              AND cva.acmg_classification IS NOT NULL
            )
          )
        WHERE chr = OLD.chr AND pos = OLD.pos AND ref = OLD.ref AND alt = OLD.alt;
      END
    `)

    // --- case_variant_annotations triggers ---

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_cva_after_insert
      AFTER INSERT ON case_variant_annotations
      FOR EACH ROW
      BEGIN
        UPDATE cohort_variant_summary SET
          has_star = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt AND va.starred = 1
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt AND cva.starred = 1
            ) THEN 1 ELSE 0 END
          ),
          has_comment = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt
              AND va.global_comment IS NOT NULL AND va.global_comment != ''
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt
              AND cva.per_case_comment IS NOT NULL AND cva.per_case_comment != ''
            ) THEN 1 ELSE 0 END
          ),
          acmg_best = (
            SELECT ${acmgLabelCaseSql('MAX(rank)')}
            FROM (
              SELECT ${acmgRankCaseSql('va.acmg_classification')} AS rank
              FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt
              AND va.acmg_classification IS NOT NULL
              UNION ALL
              SELECT ${acmgRankCaseSql('cva.acmg_classification')}
              FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt
              AND cva.acmg_classification IS NOT NULL
            )
          )
        WHERE (chr, pos, ref, alt) IN (
          SELECT chr, pos, ref, alt FROM variants WHERE id = NEW.variant_id
        );
      END
    `)

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_cva_after_update
      AFTER UPDATE ON case_variant_annotations
      FOR EACH ROW
      WHEN OLD.starred != NEW.starred
        OR OLD.per_case_comment IS NOT NEW.per_case_comment
        OR OLD.acmg_classification IS NOT NEW.acmg_classification
      BEGIN
        UPDATE cohort_variant_summary SET
          has_star = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt AND va.starred = 1
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt AND cva.starred = 1
            ) THEN 1 ELSE 0 END
          ),
          has_comment = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt
              AND va.global_comment IS NOT NULL AND va.global_comment != ''
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt
              AND cva.per_case_comment IS NOT NULL AND cva.per_case_comment != ''
            ) THEN 1 ELSE 0 END
          ),
          acmg_best = (
            SELECT ${acmgLabelCaseSql('MAX(rank)')}
            FROM (
              SELECT ${acmgRankCaseSql('va.acmg_classification')} AS rank
              FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt
              AND va.acmg_classification IS NOT NULL
              UNION ALL
              SELECT ${acmgRankCaseSql('cva.acmg_classification')}
              FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt
              AND cva.acmg_classification IS NOT NULL
            )
          )
        WHERE (chr, pos, ref, alt) IN (
          SELECT chr, pos, ref, alt FROM variants WHERE id = NEW.variant_id
        );
      END
    `)

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_cva_after_delete
      AFTER DELETE ON case_variant_annotations
      FOR EACH ROW
      BEGIN
        UPDATE cohort_variant_summary SET
          has_star = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt AND va.starred = 1
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt AND cva.starred = 1
            ) THEN 1 ELSE 0 END
          ),
          has_comment = (
            SELECT CASE WHEN EXISTS(
              SELECT 1 FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt
              AND va.global_comment IS NOT NULL AND va.global_comment != ''
            ) OR EXISTS(
              SELECT 1 FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt
              AND cva.per_case_comment IS NOT NULL AND cva.per_case_comment != ''
            ) THEN 1 ELSE 0 END
          ),
          acmg_best = (
            SELECT ${acmgLabelCaseSql('MAX(rank)')}
            FROM (
              SELECT ${acmgRankCaseSql('va.acmg_classification')} AS rank
              FROM variant_annotations va
              WHERE va.chr = cohort_variant_summary.chr AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref AND va.alt = cohort_variant_summary.alt
              AND va.acmg_classification IS NOT NULL
              UNION ALL
              SELECT ${acmgRankCaseSql('cva.acmg_classification')}
              FROM case_variant_annotations cva
              JOIN variants v ON cva.variant_id = v.id
              WHERE v.chr = cohort_variant_summary.chr AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref AND v.alt = cohort_variant_summary.alt
              AND cva.acmg_classification IS NOT NULL
            )
          )
        WHERE (chr, pos, ref, alt) IN (
          SELECT chr, pos, ref, alt FROM variants WHERE id = OLD.variant_id
        );
      END
    `)

    // Covering indexes for common filter+sort patterns
    // Drop v13 indexes that are now prefixes of covering indexes
    db.exec(`
      DROP INDEX IF EXISTS idx_cvs_consequence;
      DROP INDEX IF EXISTS idx_cvs_gene;

      CREATE INDEX IF NOT EXISTS idx_cvs_covering_common
        ON cohort_variant_summary(consequence, gnomad_af, carrier_count);

      CREATE INDEX IF NOT EXISTS idx_cvs_gene_covering
        ON cohort_variant_summary(gene_symbol, carrier_count);
    `)

    db.exec('PRAGMA user_version = 14')
  }

  // ── Migration v15: Filter presets table ──────────────────
  if (currentVersion < 15) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS filter_presets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        filter_json TEXT NOT NULL DEFAULT '{}',
        is_built_in INTEGER NOT NULL DEFAULT 0,
        is_visible INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_filter_presets_name
        ON filter_presets(name);
    `)

    // Seed built-in presets
    const now = Date.now()
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO filter_presets
        (name, description, filter_json, is_built_in, is_visible, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?, ?)`
    )
    for (const preset of BUILT_IN_PRESETS) {
      insertStmt.run(
        preset.name,
        preset.description,
        JSON.stringify(preset.filterJson),
        preset.sortOrder,
        now,
        now
      )
    }

    db.exec('PRAGMA user_version = 15')
  }

  // ── Migration v16: Rework built-in presets to clinical combos ──
  if (currentVersion < 16) {
    // Preserve user visibility preferences for built-in presets before reseeding
    const existingVisibility = new Map<string, number>()
    const existingRows = db
      .prepare('SELECT name, is_visible FROM filter_presets WHERE is_built_in = 1')
      .all() as { name: string; is_visible: number }[]
    for (const row of existingRows) {
      existingVisibility.set(row.name, row.is_visible)
    }
    // Delete old built-in presets and re-seed with clinically meaningful combos
    db.exec('DELETE FROM filter_presets WHERE is_built_in = 1')

    const now = Date.now()
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO filter_presets
        (name, description, filter_json, is_built_in, is_visible, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, ?, ?)`
    )
    for (const preset of BUILT_IN_PRESETS) {
      insertStmt.run(
        preset.name,
        preset.description,
        JSON.stringify(preset.filterJson),
        preset.sortOrder,
        now,
        now
      )
    }

    // Restore user visibility preferences for presets that existed before
    const restoreStmt = db.prepare(
      'UPDATE filter_presets SET is_visible = ? WHERE name = ? AND is_built_in = 1'
    )
    for (const [name, isVisible] of existingVisibility) {
      restoreStmt.run(isVisible, name)
    }

    db.exec('PRAGMA user_version = 16')
  }

  // ── v17: Performance indexes for annotation filter queries ──────────
  if (currentVersion < 17) {
    db.exec(`
      -- Composite index for tag filtering: (case_id, tag_id) for WHERE clause,
      -- variant_id last makes the index covering for SELECT variant_id
      CREATE INDEX IF NOT EXISTS idx_variant_tags_case_tag
        ON variant_tags(case_id, tag_id, variant_id);

      -- Partial index for starred filter (only rows where starred=1)
      CREATE INDEX IF NOT EXISTS idx_cva_case_starred
        ON case_variant_annotations(case_id, variant_id)
        WHERE starred = 1;

      -- Index for ACMG classification filter queries
      CREATE INDEX IF NOT EXISTS idx_cva_case_acmg
        ON case_variant_annotations(case_id, acmg_classification);

      -- Composite index for global annotation coordinate lookups
      -- (covers EXISTS subqueries in star/comment/ACMG scope='all' filters)
      CREATE INDEX IF NOT EXISTS idx_va_coords_starred
        ON variant_annotations(chr, pos, ref, alt, starred);

      PRAGMA user_version = 17;
    `)
  }

  // ── v18: Add composite index on variant_annotations for coordinate lookups ──
  if (currentVersion < 18) {
    db.exec(`
      -- Explicit composite index for coordinate-based annotation lookups.
      -- The UNIQUE constraint on (chr, pos, ref, alt) creates an implicit index,
      -- but this explicit index includes acmg_classification for covering queries
      -- in the starred/comment/ACMG scope='all' UNION filters.
      CREATE INDEX IF NOT EXISTS idx_variant_annotations_coords_acmg
        ON variant_annotations(chr, pos, ref, alt, acmg_classification);

      PRAGMA user_version = 18;
    `)
  }

  // ── v19: panels, panel_genes, case_active_panels + cases.genome_build ──
  if (currentVersion < 19) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS panels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        version TEXT,
        source TEXT NOT NULL DEFAULT 'manual',
        source_id TEXT,
        source_metadata TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS panel_genes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
        hgnc_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        UNIQUE(panel_id, hgnc_id)
      );

      CREATE TABLE IF NOT EXISTS case_active_panels (
        case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
        panel_id INTEGER NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
        padding_bp INTEGER NOT NULL DEFAULT 5000,
        activated_at INTEGER NOT NULL,
        PRIMARY KEY (case_id, panel_id)
      );

      CREATE INDEX IF NOT EXISTS idx_panel_genes_panel ON panel_genes(panel_id);
      CREATE INDEX IF NOT EXISTS idx_case_active_panels_case ON case_active_panels(case_id);
    `)

    // Add genome_build column to cases
    const caseCols = db.prepare("PRAGMA table_info('cases')").all() as Array<{ name: string }>
    if (!caseCols.some((c) => c.name === 'genome_build')) {
      db.exec("ALTER TABLE cases ADD COLUMN genome_build TEXT DEFAULT 'GRCh38'")
      db.exec("UPDATE cases SET genome_build = 'GRCh38' WHERE genome_build IS NULL")
    }

    db.exec('PRAGMA user_version = 19')
  }

  // v20: variant_frequency table for internal AF tracking (#106)
  if (currentVersion < 20) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS variant_frequency (
        chr TEXT NOT NULL,
        pos INTEGER NOT NULL,
        ref TEXT NOT NULL,
        alt TEXT NOT NULL,
        case_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (chr, pos, ref, alt)
      );
    `)

    // Backfill from existing variants
    db.exec(`
      INSERT OR IGNORE INTO variant_frequency (chr, pos, ref, alt, case_count)
      SELECT chr, pos, ref, alt, COUNT(DISTINCT case_id) as case_count
      FROM variants
      GROUP BY chr, pos, ref, alt;
    `)

    db.exec('PRAGMA user_version = 20')
  }

  // v21: analysis_groups + analysis_group_members for family/trio support (#107)
  if (currentVersion < 21) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS analysis_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        group_type TEXT NOT NULL DEFAULT 'family'
          CHECK(group_type IN ('family', 'tumor_normal')),
        description TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
      );

      CREATE TABLE IF NOT EXISTS analysis_group_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id INTEGER NOT NULL REFERENCES analysis_groups(id) ON DELETE CASCADE,
        case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN (
          'proband', 'father', 'mother', 'sibling', 'partner', 'other',
          'tumor', 'normal'
        )),
        affected_status TEXT NOT NULL DEFAULT 'unknown'
          CHECK(affected_status IN ('affected', 'unaffected', 'unknown')),
        individual_id TEXT,
        UNIQUE(group_id, case_id)
      );

      CREATE INDEX IF NOT EXISTS idx_agm_group ON analysis_group_members(group_id);
      CREATE INDEX IF NOT EXISTS idx_agm_case ON analysis_group_members(case_id);
    `)

    db.exec('PRAGMA user_version = 21')
  }

  // v22: Cross-case variant coordinate index for trio inheritance queries (#107)
  if (currentVersion < 22) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_variants_coord_case
        ON variants(chr, pos, ref, alt, case_id);
    `)
    db.exec('PRAGMA user_version = 22')
  }

  // v23: VCF import columns on variants + cases (#42)
  if (currentVersion < 23) {
    // Add VCF-specific columns to variants table (idempotent)
    const varCols = db.prepare('PRAGMA table_info(variants)').all() as { name: string }[]
    const varColNames = new Set(varCols.map((c) => c.name))
    if (!varColNames.has('gq')) db.exec('ALTER TABLE variants ADD COLUMN gq REAL')
    if (!varColNames.has('dp')) db.exec('ALTER TABLE variants ADD COLUMN dp INTEGER')
    if (!varColNames.has('ad_ref')) db.exec('ALTER TABLE variants ADD COLUMN ad_ref INTEGER')
    if (!varColNames.has('ad_alt')) db.exec('ALTER TABLE variants ADD COLUMN ad_alt INTEGER')
    if (!varColNames.has('ab')) db.exec('ALTER TABLE variants ADD COLUMN ab REAL')
    if (!varColNames.has('filter')) db.exec('ALTER TABLE variants ADD COLUMN filter TEXT')
    if (!varColNames.has('info_json')) db.exec('ALTER TABLE variants ADD COLUMN info_json TEXT')
    if (!varColNames.has('source_format'))
      db.exec('ALTER TABLE variants ADD COLUMN source_format TEXT')

    // Add VCF-specific columns to cases table (idempotent)
    const caseCols = db.prepare('PRAGMA table_info(cases)').all() as { name: string }[]
    const caseColNames = new Set(caseCols.map((c) => c.name))
    if (!caseColNames.has('source_format'))
      db.exec('ALTER TABLE cases ADD COLUMN source_format TEXT')
    if (!caseColNames.has('sample_name')) db.exec('ALTER TABLE cases ADD COLUMN sample_name TEXT')

    // Partial index for variants with unmapped INFO fields
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_variants_info_json
        ON variants(case_id) WHERE info_json IS NOT NULL;
    `)

    db.exec('PRAGMA user_version = 23')
  }

  // v24: Normalize ACMG classification labels to ClinVar sentence case
  if (currentVersion < 24) {
    // Step 1: Normalize variant_annotations
    db.exec(`
      UPDATE variant_annotations SET acmg_classification = 'Pathogenic'
        WHERE acmg_classification = 'P';
      UPDATE variant_annotations SET acmg_classification = 'Likely pathogenic'
        WHERE acmg_classification IN ('Likely Pathogenic', 'LP');
      UPDATE variant_annotations SET acmg_classification = 'Uncertain significance'
        WHERE acmg_classification IN ('VUS', 'Uncertain Significance');
      UPDATE variant_annotations SET acmg_classification = 'Likely benign'
        WHERE acmg_classification IN ('Likely Benign', 'LB');
      UPDATE variant_annotations SET acmg_classification = 'Benign'
        WHERE acmg_classification = 'B';
    `)

    // Step 2: Normalize case_variant_annotations
    db.exec(`
      UPDATE case_variant_annotations SET acmg_classification = 'Pathogenic'
        WHERE acmg_classification = 'P';
      UPDATE case_variant_annotations SET acmg_classification = 'Likely pathogenic'
        WHERE acmg_classification IN ('Likely Pathogenic', 'LP');
      UPDATE case_variant_annotations SET acmg_classification = 'Uncertain significance'
        WHERE acmg_classification IN ('VUS', 'Uncertain Significance');
      UPDATE case_variant_annotations SET acmg_classification = 'Likely benign'
        WHERE acmg_classification IN ('Likely Benign', 'LB');
      UPDATE case_variant_annotations SET acmg_classification = 'Benign'
        WHERE acmg_classification = 'B';
    `)

    // Step 3: Recompute acmg_best in cohort_variant_summary
    const hasSummary = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='cohort_variant_summary'"
      )
      .get()
    if (hasSummary != null) {
      db.exec(`
        UPDATE cohort_variant_summary SET acmg_best = (
          SELECT ${acmgLabelCaseSql('MAX(rank)')}
          FROM (
            SELECT ${acmgRankCaseSql('va.acmg_classification')} AS rank
            FROM variant_annotations va
            WHERE va.chr = cohort_variant_summary.chr
              AND va.pos = cohort_variant_summary.pos
              AND va.ref = cohort_variant_summary.ref
              AND va.alt = cohort_variant_summary.alt
              AND va.acmg_classification IS NOT NULL
            UNION ALL
            SELECT ${acmgRankCaseSql('cva.acmg_classification')} AS rank
            FROM case_variant_annotations cva
            JOIN variants v ON v.id = cva.variant_id
            WHERE v.chr = cohort_variant_summary.chr
              AND v.pos = cohort_variant_summary.pos
              AND v.ref = cohort_variant_summary.ref
              AND v.alt = cohort_variant_summary.alt
              AND cva.acmg_classification IS NOT NULL
          )
        )
      `)
    }

    db.exec('PRAGMA user_version = 24')
  }

  // ── v25: Multi-variant type support (SV/CNV/STR extension tables) ──
  if (currentVersion < 25) {
    // 1. New columns on variants table
    const varCols = db.pragma('table_info(variants)') as Array<{ name: string }>
    if (!varCols.some((c) => c.name === 'variant_type')) {
      db.exec("ALTER TABLE variants ADD COLUMN variant_type TEXT NOT NULL DEFAULT 'snv'")
      db.exec('ALTER TABLE variants ADD COLUMN end_pos INTEGER')
      db.exec('ALTER TABLE variants ADD COLUMN sv_type TEXT')
      db.exec('ALTER TABLE variants ADD COLUMN sv_length INTEGER')
      db.exec('ALTER TABLE variants ADD COLUMN caller TEXT')
    }

    // 2. Classify existing variants by REF/ALT length
    db.exec(`
      UPDATE variants SET variant_type =
        CASE
          WHEN length(ref) = 1 AND length(alt) = 1 THEN 'snv'
          ELSE 'indel'
        END
    `)

    // 3. Indexes on new columns
    db.exec('CREATE INDEX IF NOT EXISTS idx_variants_type ON variants(variant_type)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_variants_type_case ON variants(variant_type, case_id)')
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_variants_end_pos ON variants(chr, end_pos) WHERE end_pos IS NOT NULL'
    )

    // 4. SV extension table
    db.exec(`
      CREATE TABLE IF NOT EXISTS variant_sv (
        variant_id INTEGER PRIMARY KEY,
        sv_is_precise INTEGER,
        cipos_left INTEGER, cipos_right INTEGER,
        ciend_left INTEGER, ciend_right INTEGER,
        support INTEGER, coverage TEXT, strand TEXT,
        stdev_len REAL, stdev_pos REAL, vaf REAL,
        dr INTEGER, dv INTEGER,
        pe_support INTEGER, sr_support INTEGER,
        event_id TEXT, mate_id TEXT,
        FOREIGN KEY (variant_id) REFERENCES variants(id) ON DELETE CASCADE
      )
    `)

    // 5. CNV extension table
    db.exec(`
      CREATE TABLE IF NOT EXISTS variant_cnv (
        variant_id INTEGER PRIMARY KEY,
        copy_number INTEGER, copy_number_quality INTEGER,
        homozygosity_ref REAL, homozygosity_alt REAL,
        sm REAL, bin_count INTEGER,
        FOREIGN KEY (variant_id) REFERENCES variants(id) ON DELETE CASCADE
      )
    `)
    db.exec('CREATE INDEX IF NOT EXISTS idx_cnv_copy_number ON variant_cnv(copy_number)')

    // 6. STR extension table
    db.exec(`
      CREATE TABLE IF NOT EXISTS variant_str (
        variant_id INTEGER PRIMARY KEY,
        repeat_id TEXT, variant_catalog_id TEXT,
        repeat_unit TEXT, display_repeat_unit TEXT,
        ref_copies REAL, alt_copies TEXT,
        repeat_length INTEGER,
        str_status TEXT, normal_max INTEGER, pathologic_min INTEGER,
        disease TEXT, inheritance_mode TEXT,
        source_display TEXT, rank_score TEXT,
        locus_coverage REAL, support_type TEXT, confidence_interval TEXT,
        FOREIGN KEY (variant_id) REFERENCES variants(id) ON DELETE CASCADE
      )
    `)
    db.exec('CREATE INDEX IF NOT EXISTS idx_str_repeat_id ON variant_str(repeat_id)')
    db.exec('CREATE INDEX IF NOT EXISTS idx_str_disease ON variant_str(disease)')

    // 7. Case import files provenance table
    db.exec(`
      CREATE TABLE IF NOT EXISTS case_import_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        variant_type TEXT NOT NULL,
        caller TEXT,
        variant_count INTEGER NOT NULL DEFAULT 0,
        annotation_format TEXT,
        imported_at INTEGER NOT NULL,
        FOREIGN KEY (case_id) REFERENCES cases(id) ON DELETE CASCADE
      )
    `)
    db.exec('CREATE INDEX IF NOT EXISTS idx_case_import_files_case ON case_import_files(case_id)')

    // 8. Rebuild cohort_variant_summary + gene_burden_summary with composite PKs.
    //
    // The previous schemas used PK (chr,pos,ref,alt) and gene_symbol alone.
    // With multi-variant-type + multi-build support, the same coordinate can
    // legitimately exist multiple times under different (variant_type, genome_build)
    // combinations, so those PKs are no longer sufficient. ALTER TABLE cannot
    // change a PRIMARY KEY in SQLite, so we DROP and recreate — the data is
    // fully derivable from the `variants` table, and we mark the summary as
    // stale so the next cohort access rebuilds it from scratch.
    db.exec('DROP INDEX IF EXISTS idx_cvs_gene')
    db.exec('DROP INDEX IF EXISTS idx_cvs_carrier')
    db.exec('DROP INDEX IF EXISTS idx_cvs_filters')
    db.exec('DROP INDEX IF EXISTS idx_cvs_consequence')
    db.exec('DROP INDEX IF EXISTS idx_cvs_cohort_freq')
    db.exec('DROP INDEX IF EXISTS idx_cvs_covering_common')
    db.exec('DROP INDEX IF EXISTS idx_cvs_gene_covering')
    db.exec('DROP TABLE IF EXISTS cohort_variant_summary')
    db.exec(`
      CREATE TABLE cohort_variant_summary (
        chr TEXT NOT NULL,
        pos INTEGER NOT NULL,
        ref TEXT NOT NULL,
        alt TEXT NOT NULL,
        variant_type TEXT NOT NULL DEFAULT 'snv',
        genome_build TEXT NOT NULL DEFAULT 'GRCh38',
        gene_symbol TEXT,
        cdna TEXT,
        aa_change TEXT,
        consequence TEXT,
        func TEXT,
        clinvar TEXT,
        gnomad_af REAL,
        cadd REAL,
        transcript TEXT,
        omim_mim_number TEXT,
        carrier_count INTEGER NOT NULL,
        het_count INTEGER NOT NULL,
        hom_count INTEGER NOT NULL,
        variant_key TEXT NOT NULL,
        has_star INTEGER NOT NULL DEFAULT 0,
        has_comment INTEGER NOT NULL DEFAULT 0,
        acmg_best TEXT,
        cohort_frequency REAL,
        PRIMARY KEY (chr, pos, ref, alt, variant_type, genome_build)
      )
    `)
    db.exec(`
      CREATE INDEX idx_cvs_carrier ON cohort_variant_summary(carrier_count);
      CREATE INDEX idx_cvs_filters ON cohort_variant_summary(gnomad_af, cadd);
      CREATE INDEX idx_cvs_cohort_freq ON cohort_variant_summary(cohort_frequency);
      CREATE INDEX idx_cvs_covering_common
        ON cohort_variant_summary(consequence, gnomad_af, carrier_count);
      CREATE INDEX idx_cvs_gene_covering
        ON cohort_variant_summary(gene_symbol, carrier_count);
      CREATE INDEX idx_cvs_type_build ON cohort_variant_summary(variant_type, genome_build);
    `)

    db.exec('DROP INDEX IF EXISTS idx_gbs_affected')
    db.exec('DROP TABLE IF EXISTS gene_burden_summary')
    db.exec(`
      CREATE TABLE gene_burden_summary (
        gene_symbol TEXT NOT NULL,
        genome_build TEXT NOT NULL DEFAULT 'GRCh38',
        variant_count INTEGER NOT NULL,
        unique_variant_count INTEGER NOT NULL,
        affected_case_count INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (gene_symbol, genome_build)
      )
    `)
    db.exec('CREATE INDEX idx_gbs_affected ON gene_burden_summary(affected_case_count DESC)')

    // 9. Mark cohort summary as stale for full rebuild (derives variant_type from variants)
    const metaExists = (
      db
        .prepare(
          "SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name='cohort_summary_meta'"
        )
        .get() as { c: number }
    ).c
    if (metaExists > 0) {
      db.exec("INSERT OR REPLACE INTO cohort_summary_meta (key, value) VALUES ('is_stale', '1')")
    }

    db.exec('PRAGMA user_version = 25')
  }

  // ── v26: FTS5 virtual tables for variant_sv + variant_str ──
  //
  // Adds two new FTS5 external-content virtual tables so the renderer can
  // search over structural-variant breakend identifiers (event_id, mate_id)
  // and short-tandem-repeat metadata (repeat_id, variant_catalog_id,
  // repeat_unit, display_repeat_unit, str_status, disease).
  //
  // variant_cnv is intentionally excluded — its v25 schema is entirely
  // numeric (copy_number, copy_number_quality, homozygosity_ref/alt, sm,
  // bin_count) and has nothing worth tokenizing.
  //
  // Trigger names follow the `${source_table}_fts_${ai|au|ad}` convention
  // used by variants_fts_* triggers in schema.ts — this is the convention
  // the shared fts-trigger-management helper expects when tearing down
  // triggers during bulk inserts via its `${ftsTable}${suffix}` derivation.
  //
  // Backfill runs BEFORE trigger creation so the triggers don't fire
  // during the initial population.
  if (currentVersion < 26) {
    // variant_sv_fts (2 indexed text columns)
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS variant_sv_fts USING fts5(
        event_id, mate_id,
        content='variant_sv',
        content_rowid='variant_id',
        tokenize='unicode61 remove_diacritics 2'
      )
    `)
    db.exec(`
      INSERT INTO variant_sv_fts(rowid, event_id, mate_id)
      SELECT variant_id, event_id, mate_id FROM variant_sv
    `)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS variant_sv_fts_ai AFTER INSERT ON variant_sv BEGIN
        INSERT INTO variant_sv_fts(rowid, event_id, mate_id)
          VALUES (new.variant_id, new.event_id, new.mate_id);
      END
    `)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS variant_sv_fts_au AFTER UPDATE ON variant_sv BEGIN
        INSERT INTO variant_sv_fts(variant_sv_fts, rowid, event_id, mate_id)
          VALUES('delete', old.variant_id, old.event_id, old.mate_id);
        INSERT INTO variant_sv_fts(rowid, event_id, mate_id)
          VALUES (new.variant_id, new.event_id, new.mate_id);
      END
    `)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS variant_sv_fts_ad AFTER DELETE ON variant_sv BEGIN
        INSERT INTO variant_sv_fts(variant_sv_fts, rowid, event_id, mate_id)
          VALUES('delete', old.variant_id, old.event_id, old.mate_id);
      END
    `)

    // variant_str_fts (6 indexed text columns)
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS variant_str_fts USING fts5(
        repeat_id, variant_catalog_id, repeat_unit, display_repeat_unit, str_status, disease,
        content='variant_str',
        content_rowid='variant_id',
        tokenize='unicode61 remove_diacritics 2'
      )
    `)
    db.exec(`
      INSERT INTO variant_str_fts(rowid, repeat_id, variant_catalog_id, repeat_unit, display_repeat_unit, str_status, disease)
      SELECT variant_id, repeat_id, variant_catalog_id, repeat_unit, display_repeat_unit, str_status, disease FROM variant_str
    `)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS variant_str_fts_ai AFTER INSERT ON variant_str BEGIN
        INSERT INTO variant_str_fts(rowid, repeat_id, variant_catalog_id, repeat_unit, display_repeat_unit, str_status, disease)
          VALUES (new.variant_id, new.repeat_id, new.variant_catalog_id, new.repeat_unit, new.display_repeat_unit, new.str_status, new.disease);
      END
    `)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS variant_str_fts_au AFTER UPDATE ON variant_str BEGIN
        INSERT INTO variant_str_fts(variant_str_fts, rowid, repeat_id, variant_catalog_id, repeat_unit, display_repeat_unit, str_status, disease)
          VALUES('delete', old.variant_id, old.repeat_id, old.variant_catalog_id, old.repeat_unit, old.display_repeat_unit, old.str_status, old.disease);
        INSERT INTO variant_str_fts(rowid, repeat_id, variant_catalog_id, repeat_unit, display_repeat_unit, str_status, disease)
          VALUES (new.variant_id, new.repeat_id, new.variant_catalog_id, new.repeat_unit, new.display_repeat_unit, new.str_status, new.disease);
      END
    `)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS variant_str_fts_ad AFTER DELETE ON variant_str BEGIN
        INSERT INTO variant_str_fts(variant_str_fts, rowid, repeat_id, variant_catalog_id, repeat_unit, display_repeat_unit, str_status, disease)
          VALUES('delete', old.variant_id, old.repeat_id, old.variant_catalog_id, old.repeat_unit, old.display_repeat_unit, old.str_status, old.disease);
      END
    `)

    db.exec('PRAGMA user_version = 26')
  }

  // ── v27: filter_presets.kind discriminator + built-in shortlist preset seeds ──
  //
  // Adds a `kind` discriminator column to filter_presets so classic filter
  // presets and unified-shortlist configs can coexist in one table. The
  // DEFAULT 'filter' clause backfills every pre-existing row (all the v15/v16
  // classic built-ins plus user presets) without a data migration. The CHECK
  // constraint fails closed on any future invalid kind values.
  //
  // Also seeds three built-in shortlist presets (Tier 1 candidates, All rare
  // damaging, Recessive candidates) with kind='shortlist'. Each preset stores
  // its ShortlistConfig under the `shortlist` key inside filter_json so the
  // existing rowToPreset path can parse it without special-casing.
  //
  // The seed uses raw SQL rather than FilterPresetRepository — Wave 2 of the
  // unified-shortlist rollout updates the repository to read/write `kind`
  // through its public CRUD interface.
  if (currentVersion < 27) {
    // Guarded: a kill before `user_version = 27` replays this over the column.
    const presetCols27 = db.pragma('table_info(filter_presets)') as Array<{ name: string }>
    if (!presetCols27.some((c) => c.name === 'kind')) {
      db.exec(
        "ALTER TABLE filter_presets ADD COLUMN kind TEXT NOT NULL DEFAULT 'filter' CHECK (kind IN ('filter', 'shortlist'))"
      )
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_filter_presets_kind ON filter_presets(kind)')

    const now = Date.now()
    // INSERT OR IGNORE so the migration is safe to replay and does not fail
    // with UNIQUE on a pre-existing user preset that happens to share the
    // built-in name. Matches the v15/v16 built-in-preset seed pattern above.
    const insertShortlistStmt = db.prepare(
      `INSERT OR IGNORE INTO filter_presets
         (name, description, filter_json, is_built_in, is_visible, sort_order, kind, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, 'shortlist', ?, ?)`
    )

    for (const preset of BUILT_IN_SHORTLIST_PRESETS) {
      insertShortlistStmt.run(
        preset.name,
        preset.description,
        JSON.stringify({ shortlist: preset.config }),
        preset.sortOrder,
        now,
        now
      )
    }

    db.exec('PRAGMA user_version = 27')
  }

  // Migration v28: add idx_variants_case_type for case_id-first cohort scans
  // QW-10 (Phase 1 Pre-0.60 Hardening, audit Perf-01 #4/#10)
  // Keeps the existing idx_variants_type_case (variant_type, case_id) intact
  // because the variant-extension-registry planner reasoning depends on it.
  if (currentVersion < 28) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_variants_case_type ON variants(case_id, variant_type)')
    db.exec('PRAGMA user_version = 28')
  }

  // Migration v29: covering index on variants(chr, pos, ref, alt)
  // Sprint A PR-1 A1-prereq (risk-table mitigation). Mirrors PG 0009.
  // Required so the case-less coordinate JOIN in AnnotationRepository.getBatch
  // can index-scan rather than table-scan.
  if (currentVersion < 29) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_variants_coords ON variants(chr, pos, ref, alt)')
    db.exec('PRAGMA user_version = 29')
  }

  // Migration v30: end_pos on cohort_variant_summary for SV/CNV interval-overlap.
  // Sprint A PR-3 (C7 / Gate 9 parity gap-fill). The PG cohort summary built in
  // this PR supports spanning-SV panel-interval queries via end_pos overlap; this
  // mirrors that on SQLite so backend parity holds (Pass-9 #7). Sourced from
  // variants.end_pos; SNVs leave it NULL and COALESCE(end_pos, pos) preserves the
  // prior point-in-interval behaviour. Idempotent ALTER (mirrors the v14 pattern).
  if (currentVersion < 30) {
    const cvsCols30 = db.prepare('PRAGMA table_info(cohort_variant_summary)').all() as {
      name: string
    }[]
    if (!new Set(cvsCols30.map((c) => c.name)).has('end_pos')) {
      db.exec('ALTER TABLE cohort_variant_summary ADD COLUMN end_pos INTEGER')
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_cvs_end_pos ON cohort_variant_summary(chr, end_pos) WHERE end_pos IS NOT NULL'
    )
    db.exec('PRAGMA user_version = 30')
  }

  // Migration v31: projects registry
  // Sprint A PR-4 D5. Mirrors PG 0011. Single-row default backfill so Sprint E
  // doesn't have to handle projectless databases. No code references this table
  // in Sprint A. (Plan named this v30; v30 was already taken by PR-3's
  // cohort_variant_summary.end_pos migration, so this lands as v31.)
  if (currentVersion < 31) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        schema_name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT OR IGNORE INTO projects (id, name, schema_name)
        VALUES (1, 'default', 'main');
    `)
    db.exec('PRAGMA user_version = 31')
  }

  // ── Migration v32: canonical transcript impact/SO model (D1) ──
  //
  // variant_transcripts.consequence is conflated: JSON import writes the
  // IMPACT level there (correct per the variants.consequence/variants.func
  // convention), but VCF import (VEP CSQ / SnpEff ANN) writes the raw
  // Sequence Ontology term instead — corrupting impact/rarity filters once
  // the transcript-switch denormalization copies it onto variants.consequence.
  //
  // Fix: add a `func` column mirroring variants.func, and fix every import
  // path (this migration + application code) so variant_transcripts.consequence
  // = IMPACT and variant_transcripts.func = SO term on every path, matching
  // the variants table's existing convention.
  //
  // Backfill without guessing an impact:
  //   - JSON-imported rows already have the correct IMPACT in `consequence`.
  //     Recover `func` for the selected row when the parent still names that
  //     transcript and retains its SO term; other unavailable terms stay NULL.
  //   - A non-enum `consequence` is provably not an IMPACT value. Preserve it
  //     as the SO term in `func`. For the selected transcript only, recover the
  //     parent IMPACT when the parent names that same transcript; all other
  //     unavailable impacts stay NULL.
  if (currentVersion < 32) {
    const vtCols = db.prepare('PRAGMA table_info(variant_transcripts)').all() as {
      name: string
    }[]
    if (!vtCols.some((c) => c.name === 'func')) {
      db.exec('ALTER TABLE variant_transcripts ADD COLUMN func TEXT')
    }
    db.exec(`
      UPDATE variant_transcripts AS vt
         SET func = (
           SELECT v.func
             FROM variants AS v
            WHERE v.id = vt.variant_id
              AND v.transcript = vt.transcript_id
              AND v.func IS NOT NULL
         )
       WHERE vt.func IS NULL
         AND vt.is_selected = 1
         AND vt.consequence IN ('HIGH', 'MODERATE', 'LOW', 'MODIFIER')
         AND EXISTS (
           SELECT 1
             FROM variants AS v
            WHERE v.id = vt.variant_id
              AND v.transcript = vt.transcript_id
              AND v.func IS NOT NULL
         );

      UPDATE variant_transcripts AS vt
         SET func = vt.consequence,
             consequence = CASE
               WHEN vt.is_selected = 1 THEN (
                 SELECT v.consequence
                   FROM variants AS v
                  WHERE v.id = vt.variant_id
                    AND v.transcript = vt.transcript_id
                    AND v.consequence IN ('HIGH', 'MODERATE', 'LOW', 'MODIFIER')
               )
               ELSE NULL
             END
       WHERE vt.consequence IS NOT NULL
         AND vt.consequence NOT IN ('HIGH', 'MODERATE', 'LOW', 'MODIFIER')
    `)
    db.exec('PRAGMA user_version = 32')
  }

  // Migration v33: natural chromosome order (1..22, X, Y, MT). Expression
  // indexes on the shared chr-rank expression so ORDER BY rank, chr, pos can
  // walk an index on the case and cohort views. Mirrors PG 0017.
  if (currentVersion < 33) {
    createChrRankIndexes(db)
    db.exec('PRAGMA user_version = 33')
  }

  // ── Migration v35: backfill missing case_data_info provenance rows ──
  //
  // From the worker-thread import pipeline (2026-03, b309d939) until this fix,
  // the worker's INSERT omitted the NOT NULL created_at/updated_at columns, so
  // every desktop import failed its provenance write (logged, then swallowed)
  // and the case has no case_data_info row. Recreate the row exactly the way
  // v9 seeded pre-existing cases: basename of cases.file_path, created_at from
  // the case. import_file_type is only inferred when the extension is
  // unambiguous (VCF); JSON object vs columnar cannot be recovered, so NULL.
  // Existing rows (and their user-entered fields) are never touched.
  //
  // v33 is chromosome natural order (above); v34 is intentionally unused.
  if (currentVersion < 35) {
    backfillMissingCaseDataInfo(db)
    db.exec('PRAGMA user_version = 35')
  }

  // ── Migration v36: viewer / analyst / admin role model (mirrors PG 0020) ──
  if (currentVersion < 36) {
    migrateUserRoles(db)
    db.exec('PRAGMA user_version = 36')
  }

  // v37: keyset-able cohort default order (mirrors PG 0021).
  if (currentVersion < 37) {
    migrateCohortKeysetIndex(db)
    db.exec('PRAGMA user_version = 37')
  }

  // v38: cohort frequency is derived at read time (cohort-frequency-sql.ts,
  // mirrors PG 0022), so nothing maintains or reads the stored column. Drop
  // its index; the column itself stays so older code keeps working.
  if (currentVersion < 38) {
    db.exec('DROP INDEX IF EXISTS idx_cvs_cohort_freq')
    db.exec('PRAGMA user_version = 38')
  }

  // v39: exact maintained unique-variant counter for the cohort tile (#460,
  // cohort-unique-variant-count.ts), filled from the summary as it stands.
  if (currentVersion < 39) {
    const hasSummaryMeta =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cohort_summary_meta'"
        )
        .get() !== undefined
    if (hasSummaryMeta) db.exec(RECOUNT_UNIQUE_VARIANTS_SQL)
    db.exec('PRAGMA user_version = 39')
  }

  // v40: add import_status to cases to support atomic publication and safe concurrent cohort reads (#460, #461)
  if (currentVersion < 40) {
    const hasCasesTable =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cases'").get() !==
      undefined
    if (hasCasesTable) {
      const caseColumns = (
        db.prepare("PRAGMA table_info('cases')").all() as Array<{ name: string }>
      ).map((col) => col.name)
      if (!caseColumns.includes('import_status')) {
        db.exec("ALTER TABLE cases ADD COLUMN import_status TEXT NOT NULL DEFAULT 'ready'")
      }
      if (caseColumns.includes('genome_build')) {
        db.exec(
          'CREATE INDEX IF NOT EXISTS idx_cases_import_status ON cases(import_status, genome_build)'
        )
      } else {
        db.exec('CREATE INDEX IF NOT EXISTS idx_cases_import_status ON cases(import_status)')
      }
    }
    db.exec('PRAGMA user_version = 40')
  }

  // v41: stored impact / ClinVar severity ranks (#469, mirrors PG 0025).
  if (currentVersion < 41) {
    migrateSeverityRanks(db)
    db.exec('PRAGMA user_version = 41')
  }

  // v42: a split multi-allelic genotype (`1/.`) counts as het
  // (src/shared/utils/genotype.ts). v43: a case's conflicting duplicate calls
  // resolve to the highest dosage (#516). The stored counts predate both: flag
  // a populated summary stale, the app start rebuilds it.
  if (currentVersion < 43) {
    markPopulatedSummaryStale(db)
    db.exec('PRAGMA user_version = 43')
  }

  // v44: the import worker (foreign_keys = OFF) did not delete every table of
  // a case it replaced or discarded. Case ids are never reused (AUTOINCREMENT),
  // so a row whose case is gone belongs to no one. Variant-keyed tables were
  // always deleted and are not scanned.
  if (currentVersion < 44) {
    for (const { table, column, parent } of caseDependents(db)) {
      if (parent !== 'cases') continue
      db.exec(`DELETE FROM "${table}" WHERE "${column}" NOT IN (SELECT id FROM cases)`)
    }
    db.exec('PRAGMA user_version = 44')
  }

  // v45: built-in preset "Rare, not recurrent" (#455, mirrors PG 0028). A
  // database created by this version already has it from the v15/v16 seed; an
  // existing one gets it here. INSERT OR IGNORE: every existing row, and a
  // user preset of the same name, stays as it is.
  if (currentVersion < 45) {
    const preset = BUILT_IN_PRESETS.find((p) => p.name === RARE_NOT_RECURRENT_PRESET_NAME)
    const hasPresetTable =
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'filter_presets'")
        .get() !== undefined
    if (preset !== undefined && hasPresetTable) {
      const now = Date.now()
      db.prepare(
        `INSERT OR IGNORE INTO filter_presets
           (name, description, filter_json, is_built_in, is_visible, sort_order, kind, created_at, updated_at)
         VALUES (?, ?, ?, 1, 1, ?, 'filter', ?, ?)`
      ).run(
        preset.name,
        preset.description,
        JSON.stringify(preset.filterJson),
        preset.sortOrder,
        now,
        now
      )
    }

    db.exec('PRAGMA user_version = 45')
  }

  // v46 (#555, mirrors PG 0029): no-call rows are no longer carriers in the
  // cohort summary and gene burden (carrierRowSql). Counts written before
  // include them, and the incremental delete subtracts carrier rows only:
  // flag a populated summary stale, the next delete or app start rebuilds it.
  if (currentVersion < 46) {
    markPopulatedSummaryStale(db)
    db.exec('PRAGMA user_version = 46')
  }

  // v47: chromosome names per build (mirrors PG 0030 + postgres-contig-naming.ts).
  if (currentVersion < 47) {
    migrateContigNaming(db)
    db.exec('PRAGMA user_version = 47')
  }

  // v48: per-case import field dictionary (stored info key → original source
  // field, spec §16; mirrors PG 0031).
  if (currentVersion < 48) {
    const hasDataInfo =
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'case_data_info'")
        .get() !== undefined
    const columns = hasDataInfo
      ? (db.prepare('PRAGMA table_info(case_data_info)').all() as { name: string }[])
      : []
    if (hasDataInfo && !columns.some((col) => col.name === 'field_dictionary')) {
      db.exec('ALTER TABLE case_data_info ADD COLUMN field_dictionary TEXT')
    }
    db.exec('PRAGMA user_version = 48')
  }

  // v49: built-in "Evidence ranking (beta)" shortlist preset (spec §5.5,
  // §11.6; mirrors PG 0032). INSERT OR IGNORE keeps a user preset of the same
  // name and makes a replay a no-op.
  if (currentVersion < 49) {
    const hasPresetTable =
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'filter_presets'")
        .get() !== undefined
    if (hasPresetTable) {
      const now = Date.now()
      db.prepare(
        `INSERT OR IGNORE INTO filter_presets
           (name, description, filter_json, is_built_in, is_visible, sort_order, kind, created_at, updated_at)
         VALUES (?, ?, ?, 1, 1, ?, 'shortlist', ?, ?)`
      ).run(
        EVIDENCE_BETA_PRESET.name,
        EVIDENCE_BETA_PRESET.description,
        evidenceBetaFilterJson(),
        EVIDENCE_BETA_PRESET.sortOrder,
        now,
        now
      )
    }
    db.exec('PRAGMA user_version = 49')
  }

  // v50: rows imported before #547 kept VEP's %3D / %3B escapes in HGVS
  // (`p.Pro814%3D`); decode them like import now does (mirrors PG 0033).
  if (currentVersion < 50) {
    for (const table of ['variants', 'variant_transcripts', 'cohort_variant_summary']) {
      const columns = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)
      )
      if (columns.has('cdna') && columns.has('aa_change')) {
        db.exec(decodeVepHgvsEscapesSql(table))
      }
    }
    db.exec('PRAGMA user_version = 50')
  }

  // v51: import integrity (PG 0034 drops variant_frequency too).
  //  - variant_frequency has had no reader since the carrier frequency moved
  //    to the cohort summary (#555, #595);
  //  - idx_variants_coords (v29) duplicates idx_variants_chr_pos_ref_alt and
  //    cost a second index write per imported row (#564);
  //  - cases.variant_count is recounted once: the cohort total sums it now
  //    (#560), and multi-file appends set it only after their rows (#551).
  if (currentVersion < 51) {
    db.exec('DROP TABLE IF EXISTS variant_frequency')
    db.exec('DROP INDEX IF EXISTS idx_variants_coords')
    const hasCasesAndVariants =
      (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('cases', 'variants')"
          )
          .get() as { c: number }
      ).c === 2
    if (hasCasesAndVariants) {
      db.exec(`
        UPDATE cases SET variant_count = counted.n
          FROM (SELECT c.id, (SELECT COUNT(*) FROM variants v WHERE v.case_id = c.id) AS n
                  FROM cases c) counted
         WHERE counted.id = cases.id AND cases.variant_count IS NOT counted.n`)
    }
    db.exec('PRAGMA user_version = 51')
  }

  // v52 (#577, mirrors PG 0035): global annotations keyed by genome build (copy, never move).
  if (currentVersion < 52) {
    migrateAnnotationBuildKey(db)
    db.exec('PRAGMA user_version = 52')
  }

  // v53 (#570, mirrors PG 0036): built-in presets named by clinical question. A
  // preset keeps its old name when a user preset already has the new one.
  if (currentVersion < 53) {
    const hasPresetTable =
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'filter_presets'")
        .get() !== undefined
    if (hasPresetTable) {
      const rename = db.prepare(
        `UPDATE filter_presets SET name = ?, description = ?, updated_at = ?
          WHERE name = ? AND is_built_in = 1
            AND NOT EXISTS (SELECT 1 FROM filter_presets WHERE name = ?)`
      )
      const now = Date.now()
      for (const [oldName, newName, description] of BUILT_IN_PRESET_RENAMES_V53) {
        rename.run(newName, description, now, oldName, newName)
      }
    }
    db.exec('PRAGMA user_version = 53')
  }

  // v54 (#573, mirrors PG 0037): SV type and unsigned length as summary facts
  // next to end_pos (cohort-representative.ts), so the cohort sorts and
  // filters them. A populated summary is flagged stale and rebuilt to fill them.
  if (currentVersion < 54) {
    const summaryColumns = new Set(
      (db.prepare('PRAGMA table_info(cohort_variant_summary)').all() as { name: string }[]).map(
        (c) => c.name
      )
    )
    if (summaryColumns.size > 0) {
      if (!summaryColumns.has('sv_type')) {
        db.exec('ALTER TABLE cohort_variant_summary ADD COLUMN sv_type TEXT')
      }
      if (!summaryColumns.has('sv_length')) {
        db.exec('ALTER TABLE cohort_variant_summary ADD COLUMN sv_length INTEGER')
      }
      markPopulatedSummaryStale(db)
    }
    db.exec('PRAGMA user_version = 54')
  }

  // v55 (#125, mirrors PG 0038): the default quick-flag tags. A name a user
  // already has (in any letter case) is skipped; user tags are never changed.
  if (currentVersion < 55) {
    const hasTagTable =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tags'").get() !==
      undefined
    if (hasTagTable) {
      const seed = db.prepare(
        `INSERT INTO tags (name, color, created_at) SELECT ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM tags WHERE lower(name) = lower(?))`
      )
      const now = Date.now()
      for (const tag of DEFAULT_TAGS) seed.run(tag.name, tag.color, now, tag.name)
    }
    db.exec('PRAGMA user_version = 55')
  }

  // v56 (#586, mirrors PG 0039): the VCF FORMAT PS phase set id of each call,
  // for phase-aware compound-het labels. Rows imported before have none (NULL).
  if (currentVersion < 56) {
    const variantColumns = (
      db.prepare('PRAGMA table_info(variants)').all() as { name: string }[]
    ).map((c) => c.name)
    if (variantColumns.length > 0 && !variantColumns.includes('ps')) {
      db.exec('ALTER TABLE variants ADD COLUMN ps INTEGER')
    }
    db.exec('PRAGMA user_version = 56')
  }

  // v57 (#587, mirrors PG 0040): rows imported before allele trimming get the
  // minimal alleles an import stores now (allele-trim-migration.ts).
  if (currentVersion < 57) {
    migrateAlleleTrim(db)
    db.exec('PRAGMA user_version = 57')
  }

  // v58 (#600, mirrors PG 0041): an HPO term can be excluded (looked for, absent)
  // or key (the leading finding), never both. Existing rows stay present, not key.
  if (currentVersion < 58) {
    const hpoColumns = (
      db.prepare('PRAGMA table_info(case_hpo_terms)').all() as { name: string }[]
    ).map((c) => c.name)
    // One transaction, each column checked on its own: a crash between the two
    // ALTERs must not leave "key" missing behind a bumped version.
    db.transaction(() => {
      if (hpoColumns.length > 0 && !hpoColumns.includes('excluded')) {
        db.exec('ALTER TABLE case_hpo_terms ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0')
      }
      if (hpoColumns.length > 0 && !hpoColumns.includes('key')) {
        db.exec(`ALTER TABLE case_hpo_terms ADD COLUMN "key" INTEGER NOT NULL DEFAULT 0
          CHECK (NOT ("key" = 1 AND excluded = 1))`)
      }
      db.exec('PRAGMA user_version = 58')
    })()
  }

  // v59 (#600, mirrors PG 0042): per-case gene phenotype scores, computed once per
  // HPO profile and HPO data key (case-phenotype-scores.ts); reads only join them.
  if (currentVersion < 59) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS case_phenotype_scores (
        case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
        gene_symbol TEXT NOT NULL,
        score REAL NOT NULL,
        best_disease TEXT,
        PRIMARY KEY (case_id, gene_symbol)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS case_phenotype_state (
        case_id INTEGER PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE,
        profile_hash TEXT NOT NULL,
        hpo_data_key TEXT,
        computed_at INTEGER NOT NULL
      );
      PRAGMA user_version = 59;
    `)
  }

  // v60: indexes covered by a wider one, each a write per imported and deleted row.
  if (currentVersion < 60) {
    dropRedundantIndexes(db)
    db.exec('PRAGMA user_version = 60')
  }

  // v61: text that JSON imports stored in number columns sorts above every number.
  if (currentVersion < 61) {
    migrateNumericText(db)
    db.exec('PRAGMA user_version = 61')
  }

  // v62 (#743): the cohort's chromosome order is total, and its index carries it.
  if (currentVersion < 62) {
    db.transaction(() => {
      migrateCohortChrOrderIndex(db)
      db.exec('PRAGMA user_version = 62')
    })()
  }

  // v63 (#744, mirrors PG 0044): deletions get the end an import stores now.
  if (currentVersion < 63) {
    migrateSequenceEnds(db)
    db.exec('PRAGMA user_version = 63')
  }

  // v64: a search index of consequence terms and transcripts, as PostgreSQL has.
  if (currentVersion < 64) {
    migrateVariantTermsFts(db)
    db.exec('PRAGMA user_version = 64')
  }

  if (currentVersion < 65) migrateCompoundHetIndex(db)

  // Not a version: derived summary keys that drifted on real data are restored on every open.
  repairSummaryKeys(db)
}

function decodeVepHgvsEscapesSql(table: string): string {
  const decode = (column: string): string =>
    `${column} = REPLACE(REPLACE(${column}, '%3D', '='), '%3B', ';')`
  return `UPDATE ${table} SET ${decode('cdna')}, ${decode('aa_change')}
           WHERE instr(cdna, '%3') > 0 OR instr(aa_change, '%3') > 0`
}

function backfillMissingCaseDataInfo(db: Database.Database): void {
  const hasTable =
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'case_data_info'")
      .get() !== undefined
  if (!hasTable) return

  const missing = db
    .prepare(
      `SELECT c.id, c.file_path, c.created_at FROM cases c
        WHERE NOT EXISTS (SELECT 1 FROM case_data_info d WHERE d.case_id = c.id)`
    )
    .all() as Array<{ id: number; file_path: string | null; created_at: number | null }>
  if (missing.length === 0) return

  const insert = db.prepare(
    `INSERT OR IGNORE INTO case_data_info
       (case_id, import_file_name, import_file_type, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )
  const now = Date.now()
  const backfillTransaction = db.transaction(() => {
    for (const c of missing) {
      const filePath = c.file_path ?? ''
      const parts = filePath.split(/[/\\]/)
      const fileName = parts[parts.length - 1] || filePath || null
      const fileType = /\.vcf(\.b?gz)?$/i.test(filePath) ? 'vcf' : null
      const createdAt = c.created_at !== null && c.created_at > 0 ? c.created_at : now
      insert.run(c.id, fileName, fileType, createdAt, now)
    }
  })
  backfillTransaction()
}

/** Flag a populated cohort summary stale so the next rebuild recounts it (v43, v46). */
function markPopulatedSummaryStale(db: Database.Database): void {
  const summaryTables = db
    .prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('cohort_variant_summary', 'cohort_summary_meta')"
    )
    .get() as { c: number }
  if (
    summaryTables.c === 2 &&
    db.prepare('SELECT 1 FROM cohort_variant_summary LIMIT 1').get() !== undefined
  ) {
    db.exec("INSERT OR REPLACE INTO cohort_summary_meta (key, value) VALUES ('is_stale', '1')")
  }
}
