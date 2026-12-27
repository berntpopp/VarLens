/**
 * Alleles longer than a btree entry (2,704 bytes): the import, the cohort
 * summary and annotations used to fail with "index row size exceeds btree
 * maximum". The entry is compressed first: repeated bases always fit, and two
 * bits per base let random ones fit up to about 4 kb. The lengths that must
 * fail are therefore well above that; those that used to pass are the upgrade
 * test's.
 *
 * Gated by VARLENS_RUN_POSTGRES_E2E=1. Requires a reachable VARLENS_PG_URL.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresAnnotationsRepository } from '../../../src/main/storage/postgres/PostgresAnnotationsRepository'
import { PostgresAuditLogRepository } from '../../../src/main/storage/postgres/PostgresAuditLogRepository'
import { PostgresCaseLifecycleRepository } from '../../../src/main/storage/postgres/PostgresCaseLifecycleRepository'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { CohortSearchParamsSchema } from '../../../src/shared/types/ipc-schemas'
import type { PostgresImportWorkerOutboundMessage } from '../../../src/shared/types/postgres-import-worker'
import { globalAnnotationEntityKey } from '../../../src/shared/audit/annotation-entity-key'
import { randomBases } from '../../utils/random-bases'

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workerData: { geneRefDbPath: resolve(__dirname, '../../../resources/gene_reference.db') }
}))

const { defaultDeps, runImport } = await import('../../../src/main/workers/postgres-import-worker')

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const INSERTED = `A${randomBases(12_000)}`
/** Same length and same first 12,000 bases: only the last base differs. */
const SIBLING = INSERTED.slice(0, -1) + (INSERTED.endsWith('C') ? 'G' : 'C')
const HUGE = `A${randomBases(40_000, 7)}`
const DELETED = `G${randomBases(15_000, 11)}`

const POSITIONS = [1000, 1000, 2000, 3000, 4000]
const RECORDS = [
  [1000, 'A', INSERTED],
  [1000, 'A', SIBLING],
  [2000, 'A', HUGE],
  [3000, DELETED, 'G'],
  [4000, 'A', 'G']
] as const

describe.skipIf(!RUN)('alleles longer than a btree entry on a real PostgreSQL', () => {
  const suffix = `${Date.now()}_${randomBytes(4).toString('hex')}`
  const schema = `varlens_test_long_allele_${suffix}`
  const upgraded = `varlens_test_long_allele_up_${suffix}`
  const pool = new Pool({ connectionString: PG_URL, max: 4 })
  const directory = mkdtempSync(join(tmpdir(), 'varlens-long-allele-'))
  const vcf = join(directory, 'long.vcf')
  let first: number
  let second: number

  async function importCase(caseName: string): Promise<number> {
    const messages: PostgresImportWorkerOutboundMessage[] = []
    await runImport(
      defaultDeps,
      {
        type: 'start',
        client: { connectionString: PG_URL },
        schema,
        mode: 'single-file',
        caseName,
        filePath: vcf,
        vcfOptions: { genomeBuild: 'GRCh38' },
        batchSize: 10_000
      },
      (message) => messages.push(message)
    )
    const last = messages.at(-1)
    if (last?.type !== 'complete') throw new Error(`import failed: ${JSON.stringify(last)}`)
    return last.result.caseId
  }

  const summary = async (): Promise<Array<[number, string, number]>> => {
    const page = await new PostgresCohortRepository(pool, schema).queryVariants({
      sort_by: 'pos',
      sort_order: 'asc',
      limit: 50
    })
    return page.data.map((row) => [row.pos, row.alt, row.carrier_count])
  }

  beforeAll(async () => {
    writeFileSync(
      vcf,
      [
        '##fileformat=VCFv4.2',
        '##contig=<ID=chr6>',
        '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
        '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
        ...RECORDS.map(
          ([pos, ref, alt]) => `chr6\t${pos}\t.\t${ref}\t${alt}\t99\tPASS\t.\tGT\t0/1`
        ),
        ''
      ].join('\n')
    )
    await pool.query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
    first = await importCase('first')
    second = await importCase('second')
  }, 120_000)

  afterAll(async () => {
    rmSync(directory, { recursive: true, force: true })
    for (const name of [schema, upgraded]) {
      await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`)
    }
    await pool.end()
  }, 60_000)

  it('imports them unchanged', async () => {
    const { rows } = await pool.query<{ pos: string; ref: string; alt: string }>(
      `SELECT pos, ref, alt FROM "${schema}".variants WHERE case_id = $1 ORDER BY id`,
      [first]
    )
    expect(rows.map((row) => [Number(row.pos), row.ref, row.alt])).toEqual(
      RECORDS.map((record) => [...record])
    )
  })

  it('counts carriers per allele, keeping alleles apart that share a long prefix', async () => {
    const rows = await summary()
    expect(rows.map(([pos]) => pos)).toEqual(POSITIONS)
    expect(rows.every(([, , carriers]) => carriers === 2)).toBe(true)
    expect(new Set(rows.slice(0, 2).map(([, alt]) => alt))).toEqual(new Set([INSERTED, SIBLING]))
  })

  it('pages through them within the request schema, without a cursor that is too long', async () => {
    const cohort = new PostgresCohortRepository(pool, schema)
    const order = (rows: Array<{ pos: number; alt: string }>): string[] =>
      rows.map((row) => `${row.pos}:${row.alt}`)
    const all = await cohort.queryVariants({ limit: 50 })
    const paged: string[] = []
    const cursors: boolean[] = []
    let cursor: string | undefined
    for (let offset = 0; offset < RECORDS.length; offset++) {
      const request = CohortSearchParamsSchema.parse({ limit: 1, offset, cursor })
      const page = await cohort.queryVariants(request)
      paged.push(...order(page.data))
      cursor = page.next_cursor
      cursors.push(cursor !== undefined)
    }
    expect(paged).toEqual(order(all.data))
    expect(cursors).toEqual([false, false, false, false, true])
  })

  it('annotates one of them, twice, without touching its sibling', async () => {
    const annotations = new PostgresAnnotationsRepository(pool, schema)
    for (const updates of [{ starred: true }, { global_comment: 'seen', starred: false }]) {
      await annotations.upsertGlobalAnnotationWithAudit(
        'chr6',
        1000,
        'A',
        INSERTED,
        'GRCh38',
        updates
      )
    }
    const keyOf = (alt: string): string =>
      globalAnnotationEntityKey({ chr: 'chr6', pos: 1000, ref: 'A', alt }, 'GRCh38')
    const audit = new PostgresAuditLogRepository(pool, schema)
    expect(await audit.getByEntityKey(keyOf(INSERTED))).toHaveLength(2)
    expect(await audit.getByEntityKey(keyOf(SIBLING))).toEqual([])
    const { rows } = await pool.query(
      `SELECT alt, starred, global_comment FROM "${schema}".variant_annotations`
    )
    expect(rows).toEqual([{ alt: INSERTED, starred: 0, global_comment: 'seen' }])
    expect(await annotations.getGlobalAnnotation('chr6', 1000, 'A', SIBLING, 'GRCh38')).toBeNull()
  })

  it('subtracts a removed case', async () => {
    await new PostgresCaseLifecycleRepository(pool, schema).hideCase(second)
    expect((await summary()).map(([, , carriers]) => carriers)).toEqual([1, 1, 1, 1, 1])
  })

  it('gives different allele pairs different keys, short or long', async () => {
    const long = 'ACGT'.repeat(400)
    const pairs = [
      ['A', 'CG'],
      ['AC', 'G'],
      ['', 'ACG'],
      ['A', '<DEL>'],
      [long, 'A'],
      [long.slice(0, -1), 'TA'],
      ['A', long],
      ['A', `${long}\\x41`],
      ['A', `${long}A`]
    ]
    const { rows } = await pool.query<{ key: string; bytes: number }>(
      `SELECT "${schema}".allele_key(ref, alt) AS key,
              octet_length("${schema}".allele_key(ref, alt)) AS bytes
         FROM unnest($1::text[], $2::text[]) AS pairs(ref, alt)`,
      [pairs.map(([ref]) => ref), pairs.map(([, alt]) => alt)]
    )
    expect(new Set(rows.map((row) => row.key)).size).toBe(pairs.length)
    expect(Math.max(...rows.map((row) => row.bytes))).toBeLessThan(1100)
  })

  it('keeps the audit history that older versions stored under the raw key', async () => {
    const audit = new PostgresAuditLogRepository(pool, schema)
    for (const length of [2_601, 4_000, 4_001]) {
      const variant = { chr: 'chr6', pos: length, ref: 'A', alt: `A${randomBases(length - 1)}` }
      const entity_key = globalAnnotationEntityKey(variant, 'GRCh38')
      // As the previous version wrote it.
      await pool.query(
        `INSERT INTO varlens_audit."audit_log"
           (project_schema, action_type, entity_type, entity_key, new_value)
         VALUES ($1, 'star', 'variant_annotation', $2, '"old"')`,
        [schema, entity_key]
      )
      await audit.append({
        action_type: 'star',
        entity_type: 'variant_annotation',
        entity_key,
        old_value: null,
        new_value: 'new'
      })
      const entityTypes = ['variant_annotation'] as const
      expect(await audit.getByEntityKey(entity_key)).toHaveLength(2)
      expect(await audit.getByEntityKey(entity_key, { entityTypes })).toHaveLength(2)
      expect(await audit.query({ entity_key })).toMatchObject({ total_count: 2 })
    }
  })

  it('leaves no index on a raw allele, and upgrades a populated database', async () => {
    await pool.query(`CREATE SCHEMA "${upgraded}"`)
    await new PostgresMigrationRunner(
      pool,
      upgraded,
      POSTGRES_MIGRATIONS.filter((migration) => migration.version < '0043')
    ).migrate()
    await pool.query(
      `INSERT INTO "${upgraded}".cohort_variant_summary
         (chr, pos, ref, alt, variant_type, genome_build, carrier_count)
       SELECT '1', i, 'A', 'G', 'snv', 'GRCh38', 1 FROM generate_series(1, 100) i`
    )
    await pool.query(
      `INSERT INTO "${upgraded}".variant_annotations (chr, pos, ref, alt, genome_build, starred, created_at, updated_at)
       VALUES ('1', 5, 'A', 'G', 'GRCh38', 1, 0, 0)`
    )
    await new PostgresMigrationRunner(pool, upgraded, POSTGRES_MIGRATIONS).migrate()

    const annotations = new PostgresAnnotationsRepository(pool, upgraded)
    await annotations.upsertGlobalAnnotation('1', 5, 'A', 'G', 'GRCh38', { global_comment: 'x' })
    const { rows } = await pool.query(
      `SELECT starred, global_comment FROM "${upgraded}".variant_annotations`
    )
    expect(rows).toEqual([{ starred: 1, global_comment: 'x' }])

    const raw = await pool.query<{ indexname: string }>(
      `SELECT c.relname AS indexname
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey::smallint[])
        WHERE n.nspname = $1 AND a.attname IN ('ref', 'alt')`,
      [upgraded]
    )
    expect(raw.rows).toEqual([])
  }, 60_000)
})
