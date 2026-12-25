import {
  BUILT_IN_PRESETS,
  BUILT_IN_PRESET_RENAMES_V53
} from '../../../src/shared/config/filter-presets.config'
import { describe, expect, it } from 'vitest'

import { DEFAULT_TAGS } from '../../../src/shared/config/default-tags.config'

import {
  EVIDENCE_BETA_PRESET,
  evidenceBetaFilterJson
} from '../../../src/main/database/evidence-ranking-preset'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'

describe('Postgres migration definitions', () => {
  it('loads the PostgreSQL migrations with SQL and sha256 checksums', () => {
    expect(POSTGRES_MIGRATIONS).toHaveLength(46)
    expect(POSTGRES_MIGRATIONS.map((migration) => migration.version)).toEqual([
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
      '0006',
      '0007',
      '0008',
      '0009',
      '0010',
      '0011',
      '0012',
      '0013',
      '0014',
      '0015',
      '0016',
      '0017',
      '0018',
      '0019',
      '0020',
      '0021',
      '0022',
      '0023',
      '0024',
      '0025',
      '0026',
      '0027',
      '0028',
      '0029',
      '0030',
      '0031',
      '0032',
      '0033',
      '0034',
      '0035',
      '0036',
      '0037',
      '0038',
      '0039',
      '0040',
      '0041',
      '0042',
      '0043',
      '0044',
      '0045',
      '0046'
    ])
    expect(POSTGRES_MIGRATIONS.map((migration) => migration.name)).toEqual([
      'create_cases',
      'create_case_metadata',
      'create_variants',
      'generated_search_documents',
      'create_workflow_tables',
      'create_audit_log',
      'perf_indexes',
      'create_users_and_settings',
      'idx_variants_coords',
      'cohort_summary',
      'projects_registry',
      'extend_audit_contract',
      'central_audit_schema',
      'variant_transcripts_func',
      'import_visibility',
      'platform_identity',
      'chr_rank_indexes',
      'case_deleting_status',
      'multi_admin',
      'user_roles',
      'cohort_keyset_index',
      'cohort_frequency_read_time',
      'cohort_gene_summary',
      'cohort_summary_maintenance',
      'annotation_severity_ranks',
      'summary_genotype_classes',
      'summary_conflicting_calls',
      'rare_not_recurrent_preset',
      'summary_carrier_rows',
      'contig_naming',
      'case_field_dictionary',
      'evidence_ranking_beta_preset',
      'decode_vep_hgvs_escapes',
      'import_integrity',
      'annotation_genome_build',
      'clinical_question_presets',
      'summary_sv_facts',
      'default_tags',
      'variant_phase_set',
      'allele_trim',
      'case_hpo_term_flags',
      'case_phenotype_scores',
      'long_allele_indexes',
      'sequence_end',
      'bounded_search_document',
      'compound_het_index'
    ])

    for (const migration of POSTGRES_MIGRATIONS) {
      expect(migration.name).not.toHaveLength(0)
      expect(migration.sql.trim()).not.toHaveLength(0)
      expect(migration.checksum).toMatch(/^[a-f0-9]{64}$/)
    }

    const perfMigration = POSTGRES_MIGRATIONS.find((migration) => migration.version === '0007')
    expect(perfMigration?.sql).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm')
    expect(perfMigration?.sql).toContain('ON "__schema__"."variants" USING BRIN (chr, pos)')
    expect(perfMigration?.sql).toContain(
      'ON "__schema__"."variants" USING GIN (gene_symbol gin_trgm_ops)'
    )

    const authMigration = POSTGRES_MIGRATIONS.find((migration) => migration.version === '0008')
    expect(authMigration?.name).toBe('create_users_and_settings')
    expect(authMigration?.sql).toContain('CREATE TABLE IF NOT EXISTS "__schema__"."users"')

    const coordsMigration = POSTGRES_MIGRATIONS.find((migration) => migration.version === '0009')
    expect(coordsMigration?.name).toBe('idx_variants_coords')
    expect(coordsMigration?.sql).toContain(
      'CREATE INDEX IF NOT EXISTS variants_coords\n  ON "__schema__"."variants" (chr, pos, ref, alt)'
    )

    const auditContractMigration = POSTGRES_MIGRATIONS.find(
      (migration) => migration.version === '0012'
    )
    expect(auditContractMigration?.name).toBe('extend_audit_contract')
    expect(auditContractMigration?.sql).toContain('auth_login_success')
    expect(auditContractMigration?.sql).toContain('api_read')
    expect(auditContractMigration?.sql).toContain('api_call')

    const centralAuditMigration = POSTGRES_MIGRATIONS.find(
      (migration) => migration.version === '0013'
    )
    expect(centralAuditMigration?.name).toBe('central_audit_schema')
    expect(centralAuditMigration?.sql).toContain('CREATE SCHEMA IF NOT EXISTS varlens_audit')
    expect(centralAuditMigration?.sql).toContain(
      'CREATE TABLE IF NOT EXISTS varlens_audit."audit_log"'
    )
    expect(centralAuditMigration?.sql).toContain('project_schema TEXT NOT NULL')
    expect(centralAuditMigration?.sql).toContain(
      'BEFORE UPDATE OR DELETE ON varlens_audit."audit_log"'
    )
    expect(centralAuditMigration?.sql).toContain('BEFORE TRUNCATE ON varlens_audit."audit_log"')
    expect(centralAuditMigration?.sql).toContain(`to_regclass('"__schema__"."audit_log"')`)
    expect(centralAuditMigration?.sql).toContain('DROP TABLE "__schema__"."audit_log"')

    const transcriptFuncMigration = POSTGRES_MIGRATIONS.find(
      (migration) => migration.version === '0014'
    )
    expect(transcriptFuncMigration?.name).toBe('variant_transcripts_func')
    expect(transcriptFuncMigration?.sql).toContain('ALTER TABLE "__schema__"."variant_transcripts"')
    expect(transcriptFuncMigration?.sql).toContain('ADD COLUMN IF NOT EXISTS func TEXT')
    expect(transcriptFuncMigration?.sql).toContain('SET func = v.func')
    expect(transcriptFuncMigration?.sql).toContain('v.func IS NOT NULL')
    expect(transcriptFuncMigration?.sql).toContain(
      'vt.is_selected = 1 AND v.transcript = vt.transcript_id'
    )
    expect(transcriptFuncMigration?.sql).toContain('FROM "__schema__"."variants" AS v')

    const platformIdentityMigration = POSTGRES_MIGRATIONS.find(
      (migration) => migration.version === '0016'
    )
    expect(platformIdentityMigration?.name).toBe('platform_identity')
    expect(platformIdentityMigration?.sql).toContain('auth_source')
    expect(platformIdentityMigration?.sql).toContain('users_single_platform_identity')
  })

  // The SQL seed and the shared preset definition must not drift apart.
  it('0028 seeds the "Rare, not recurrent" preset exactly as BUILT_IN_PRESETS defines it', () => {
    const preset = BUILT_IN_PRESETS.find((p) => p.name === 'Rare, not recurrent')
    const migration = POSTGRES_MIGRATIONS.find((m) => m.version === '0028')

    expect(preset).toEqual({
      name: 'Rare, not recurrent',
      description: 'gnomAD AF <= 1% + seen in at most 3 cases',
      filterJson: { maxGnomadAf: 0.01, maxCarriers: 3 },
      sortOrder: 8
    })
    expect(BUILT_IN_PRESETS).toHaveLength(9)
    expect(migration?.sql).toContain(`'${preset!.name}'`)
    expect(migration?.sql).toContain(`'${preset!.description}'`)
    expect(migration?.sql).toContain(`'${JSON.stringify(preset!.filterJson)}'`)
    expect(migration?.sql).toContain(`1, 1, ${preset!.sortOrder}, 'filter'`)
    expect(migration?.sql).toContain('ON CONFLICT (name) DO NOTHING')
    expect(migration?.afterApply).toBeUndefined()
  })

  // #570: the checksummed SQL and the frozen rename record (also used by SQLite v53) must not drift apart.
  it('0036 renames each old built-in exactly as BUILT_IN_PRESET_RENAMES_V53 records', () => {
    const migration = POSTGRES_MIGRATIONS.find((m) => m.version === '0036')
    expect(BUILT_IN_PRESET_RENAMES_V53).toHaveLength(8)
    for (const [oldName, newName, description] of BUILT_IN_PRESET_RENAMES_V53) {
      expect(migration?.sql).toContain(`('${oldName}', '${newName}', '${description}')`)
    }
    expect(migration?.sql).toContain('AND p.is_built_in = 1')
    expect(migration?.afterApply).toBeUndefined()
  })

  // #125: the checksummed SQL and the shared default tags (also seeded by SQLite v55) must not drift apart.
  it('0038 seeds each default tag exactly as DEFAULT_TAGS defines it', () => {
    const migration = POSTGRES_MIGRATIONS.find((m) => m.version === '0038')
    expect(DEFAULT_TAGS).toHaveLength(4)
    for (const [index, tag] of DEFAULT_TAGS.entries()) {
      expect(migration?.sql).toContain(`('${tag.name}', '${tag.color}', ${index + 1})`)
    }
    expect(migration?.sql).toContain('WHERE lower(t.name) = lower(d.name)')
    expect(migration?.afterApply).toBeUndefined()
  })

  // The SQL literal and the TypeScript preset (also seeded by SQLite v49) must
  // not drift apart; the ruleset inside is the frozen, content-addressed file.
  it('0032 seeds "Evidence ranking (beta)" exactly as evidence-ranking-preset.ts defines it', () => {
    const migration = POSTGRES_MIGRATIONS.find((m) => m.version === '0032')
    const literal = (text: string): string => `'${text.replace(/'/g, "''")}'`
    expect(migration?.sql).toContain(literal(EVIDENCE_BETA_PRESET.name))
    expect(migration?.sql).toContain(literal(EVIDENCE_BETA_PRESET.description))
    expect(migration?.sql).toContain(literal(evidenceBetaFilterJson()))
    expect(migration?.sql).toContain(`1, 1, ${EVIDENCE_BETA_PRESET.sortOrder}, 'shortlist'`)
    expect(migration?.sql).toContain('ON CONFLICT (name) DO NOTHING')
    expect(migration?.afterApply).toBeUndefined()
  })
})
