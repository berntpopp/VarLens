/**
 * Migration 0043 for texts: no btree index holds a raw text that a file can
 * fill, and a database that already has data goes on counting its genes.
 * The import itself is covered by app-parity-long-texts.test.ts.
 *
 * Gated by VARLENS_RUN_POSTGRES_E2E=1. Requires a reachable VARLENS_PG_URL.
 */
import { randomBytes } from 'node:crypto'

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  addVariantToGeneSummary,
  removeVariantFromGeneSummary
} from '../../../src/main/storage/postgres/cohort-gene-summary-sql'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresTranscriptsRepository } from '../../../src/main/storage/postgres/PostgresTranscriptsRepository'
import { randomText } from '../../utils/random-bases'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

/**
 * Raw text columns that a btree may hold, because their length is bounded.
 * A new entry needs a reason why no file can fill it with kilobytes.
 */
const BOUNDED = [
  // MAX_CONTIG_NAME_CHARS, checked by every import.
  'cohort_gene_variant_summary.chr',
  'cohort_variant_summary.chr',
  'variant_annotations.chr',
  'variants_all.chr',
  // A fixed list of values.
  'cases_all.import_status',
  'cohort_column_meta.column_name',
  'cohort_variant_summary.genome_build',
  'cohort_variant_summary.variant_type',
  'database_settings.key',
  'filter_presets.kind',
  'schema_migrations.version',
  'users.auth_source',
  'variant_annotations.genome_build',
  'variants_all.variant_type',
  // At most 255 characters (ImportCaseNameArgSchema, import-schemas.ts).
  'cases_all.name',
  // Filled from the HPO database, and by migration 0025 with its own limit.
  'case_phenotype_scores.gene_symbol',
  'clinvar_severity.raw',
  // Entered by a person or taken from a public service, not from a variant file.
  'case_comments.category',
  'case_external_ids.id_type',
  'case_hpo_terms.hpo_id',
  'cohort_groups.name',
  'filter_presets.name',
  'gene_list_items.gene_symbol',
  'gene_lists.name',
  'metric_definitions.name',
  'panel_genes.hgnc_id',
  'projects.name',
  'region_files.name',
  'tags.name',
  'users.username'
]

describe.skipIf(!RUN)('indexes on texts of any length on a real PostgreSQL', () => {
  const schema = `varlens_test_long_text_${Date.now()}_${randomBytes(4).toString('hex')}`
  const pool = new Pool({ connectionString: PG_URL, max: 2 })
  const LONG = randomText(12_000, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 5)
  /** Fitted in the old indexes, because a repeat compresses. */
  const COMPRESSIBLE = 'GENE1&GENE2&'.repeat(400)

  const variantRow = async (caseName: string, gene: string): Promise<number> => {
    const added = await pool.query<{ id: string }>(
      `INSERT INTO "${schema}".cases_all (name, file_path, file_size, variant_count, created_at)
       VALUES ($1, '', 0, 1, 0) RETURNING id`,
      [caseName]
    )
    const row = await pool.query<{ id: string }>(
      `INSERT INTO "${schema}".variants_all
         (case_id, chr, pos, ref, alt, gene_symbol, transcript, variant_type, gt_num)
       VALUES ($1, '1', 5, 'A', 'G', $2, 'T1', 'snv', '0/1') RETURNING id`,
      [added.rows[0].id, gene]
    )
    return Number(row.rows[0].id)
  }
  const genes = async (): Promise<Array<[string, number, number]>> => {
    const { rows } = await pool.query(
      `SELECT gene_symbol, variant_count, unique_variant_count
         FROM "${schema}".cohort_gene_summary ORDER BY gene_symbol COLLATE "C"`
    )
    return rows.map((r) => [r.gene_symbol, Number(r.variant_count), Number(r.unique_variant_count)])
  }

  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA "${schema}"`)
    const older = POSTGRES_MIGRATIONS.filter((migration) => migration.version < '0043')
    await new PostgresMigrationRunner(pool, schema, older).migrate()
  }, 60_000)

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await pool.end()
  }, 60_000)

  it('upgrades a populated database, which then counts long and short genes', async () => {
    const old = await variantRow('old', COMPRESSIBLE)
    await pool.query(
      `INSERT INTO "${schema}".cohort_gene_variant_summary
         (gene_symbol, chr, pos, ref, alt, carrier_count) VALUES ($1, '1', 5, 'A', 'G', 1)`,
      [COMPRESSIBLE]
    )
    await pool.query(
      `INSERT INTO "${schema}".cohort_gene_summary
         (gene_symbol, variant_count, unique_variant_count, affected_case_count)
       VALUES ($1, 1, 1, 1)`,
      [COMPRESSIBLE]
    )
    await pool.query(
      `INSERT INTO "${schema}".variant_transcripts (variant_id, transcript_id, is_selected)
       VALUES ($1, 'T1', 1)`,
      [old]
    )

    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()

    const added: number[] = []
    for (const [name, gene] of [
      ['same gene', COMPRESSIBLE],
      ['long gene', LONG],
      ['long gene again', LONG],
      ['its sibling', `${LONG}&X`]
    ]) {
      const variantId = await variantRow(name, gene)
      added.push(variantId)
      await addVariantToGeneSummary({ schema, client: pool, variantId })
    }
    expect(await genes()).toEqual([
      [LONG, 2, 1],
      [`${LONG}&X`, 1, 1],
      [COMPRESSIBLE, 2, 1]
    ])
    for (const variantId of added.slice(0, 2)) {
      await removeVariantFromGeneSummary({ schema, client: pool, variantId })
    }
    expect(await genes()).toEqual([
      [LONG, 1, 1],
      [`${LONG}&X`, 1, 1],
      [COMPRESSIBLE, 1, 1]
    ])

    const transcripts = new PostgresTranscriptsRepository(pool, schema)
    await transcripts.insertTranscriptAndSwitch(old, {
      transcript_id: 'T1',
      gene_symbol: COMPRESSIBLE,
      consequence: null,
      func: null,
      cdna: null,
      aa_change: null,
      hpo_sim_score: null,
      moi: null,
      is_selected: 1
    })
    expect(await transcripts.list(old)).toHaveLength(1)
  }, 60_000)

  it('gives different texts different keys, and a short one itself', async () => {
    const { rows: hashed } = await pool.query<{ key: string }>(
      `SELECT "${schema}".text_key($1) AS key`,
      [LONG]
    )
    const texts = [LONG, `${LONG.slice(0, -1)}\\`, `${LONG}\\x41`, `${LONG}A`, hashed[0].key]
    const { rows } = await pool.query<{ key: string }>(
      `SELECT "${schema}".text_key(value) AS key FROM unnest($1::text[]) AS texts(value)`,
      [[...texts, 'BRCA1', '']]
    )
    const keys = rows.map((row) => row.key)
    expect(new Set(keys).size).toBe(texts.length + 2)
    expect(keys.slice(-2)).toEqual(['BRCA1', ''])
    expect(Math.max(...keys.map((key) => key.length))).toBeLessThan(100)
  })

  it('no btree index holds a raw text without a bound', async () => {
    const { rows } = await pool.query<{ column: string }>(
      `SELECT DISTINCT t.relname || '.' || a.attname AS "column"
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_am m ON m.oid = c.relam AND m.amname = 'btree'
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(i.indkey::smallint[])
         JOIN pg_type y ON y.oid = a.atttypid AND y.typcategory = 'S'
        WHERE n.nspname = $1`,
      [schema]
    )
    expect(rows.map((row) => row.column).filter((column) => !BOUNDED.includes(column))).toEqual([])
  })
})
