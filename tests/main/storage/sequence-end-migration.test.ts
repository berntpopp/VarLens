/**
 * Schema v63 / PostgreSQL 0044 (#744): a deletion stored without `end_pos` was
 * missed by a panel region it reaches into. After the migration every region
 * filter of both backends finds it: case table, compiled export, cohort view.
 *
 * PostgreSQL needs VARLENS_RUN_POSTGRES_E2E=1 and a reachable VARLENS_PG_URL.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Pool } from 'pg'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { migrateSequenceEnds } from '../../../src/main/database/sequence-end-migration'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCohortRepository } from '../../../src/main/storage/postgres/PostgresCohortRepository'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import { PostgresExportRepository } from '../../../src/main/storage/postgres/PostgresExportRepository'
import { PostgresVariantReadRepository } from '../../../src/main/storage/postgres/PostgresVariantReadRepository'
import { sequenceEnd } from '../../../src/shared/genome/sequence-end'
import { VARIANT_EDIT_STAMP_KEY } from '../../../src/shared/sql/cohort-summary-rebuild'

const RUN_POSTGRES = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

type Region = { chr: string; start: number; end: number }
interface Stored {
  pos: number
  ref: string
  alt: string
  type: string
  end: number | null
}
const row = (pos: number, ref: string, alt: string, type = 'indel', end?: number): Stored => ({
  pos,
  ref,
  alt,
  type,
  end: end ?? null
})
/** The panel region, without padding. */
const EXON: Region = { chr: '1', start: 1000, end: 1100 }
const TEN = 'CCCCCCCCCC'

/** As imports before v63 stored them. */
const STORED: Record<string, Stored> = {
  // The anchor at 994, ten deleted bases 995-1004: five before the region, five in it.
  deletion: row(994, `A${TEN}`, 'A'),
  // The last deleted base is the one before the region / its first base.
  stopsShort: row(989, `A${TEN}`, 'A'),
  touches: row(990, `A${TEN}`, 'A'),
  // The anchor is in the region, every deleted base behind it: found as before.
  anchorOnly: row(1100, `A${TEN}`, 'A'),
  mnv: row(998, 'ACG', 'TTT'),
  insertion: row(999, 'A', `A${TEN}`),
  snv: row(999, 'A', 'T', 'snv'),
  // Symbolic alleles say nothing about the span; a file's END is kept.
  symbolic: row(998, 'ACG', '<DUP>', 'cnv'),
  breakend: row(997, 'ACG', 'A[2:500[', 'sv'),
  longSv: row(100, 'N', '<DEL>', 'sv', 5000),
  longDeletion: row(200, `A${'C'.repeat(1500)}`, 'A')
}
const FOUND = ['anchorOnly', 'deletion', 'longDeletion', 'longSv', 'mnv', 'touches']
const nameOf = (found: { pos: unknown; alt: unknown }): string =>
  Object.entries(STORED).find(([, s]) => s.pos === Number(found.pos) && s.alt === found.alt)?.[0] ??
  `unknown ${String(found.pos)}`

interface Backend {
  /** Store the rows as one case of a database before the migration, with its summary. */
  seed: (rows: Stored[]) => Promise<void>
  migrate: () => Promise<void>
  ends: (table: 'variants' | 'cohort_variant_summary') => Promise<Record<string, number | null>>
  /** Names per read path. */
  inRegions: (regions: Region[]) => Promise<Record<string, string[]>>
  isStale: () => Promise<boolean>
  /** Rebuild the summary from the variants. */
  rebuild: () => Promise<void>
  endBounds: () => Promise<{ min?: number; max?: number; distinctCount: number }>
  close: () => Promise<void>
}

async function openSqlite(): Promise<Backend> {
  const dir = mkdtempSync(join(tmpdir(), 'varlens-v63-'))
  const open = (): DatabaseService => new DatabaseService(join(dir, 'old.db'))
  let db = open()
  let caseId = 0
  const names = (rows: unknown): string[] =>
    (rows as Array<{ pos: number; alt: string }>).map(nameOf).sort()
  return {
    seed: async (rows) => {
      caseId = db.cases.createCase('old', '/old.vcf', 0, 'GRCh38')
      const insert = db.database.prepare(
        `INSERT INTO variants (case_id, chr, pos, ref, alt, variant_type, end_pos, gt_num)
         VALUES (?, '1', ?, ?, ?, ?, ?, '0/1')`
      )
      rows.forEach((r) => insert.run(caseId, r.pos, r.ref, r.alt, r.type, r.end))
      db.cohortSummary.rebuild()
      // The indexes of v61.
      db.database.exec(`DROP INDEX idx_cvs_long_span;
        CREATE INDEX idx_variants_end_pos ON variants(chr, end_pos) WHERE end_pos IS NOT NULL;
        CREATE INDEX idx_cvs_end_pos ON cohort_variant_summary(chr, end_pos)
          WHERE end_pos IS NOT NULL;
        PRAGMA user_version = 61`)
    },
    migrate: async () => {
      db.close()
      db = open()
    },
    ends: async (table) =>
      Object.fromEntries(
        (
          db.database.prepare(`SELECT pos, alt, end_pos FROM ${table}`).all() as Array<{
            pos: number
            alt: string
            end_pos: number | null
          }>
        ).map((r) => [nameOf(r), r.end_pos])
      ),
    inRegions: async (panel_intervals) => {
      const filter = { case_id: caseId, panel_intervals }
      const { sql, parameters } = db.variants.compileExportQuery(filter, 1000)
      return {
        table: names(db.variants.getVariants(filter, 1000, 0).data),
        export: names(db.database.prepare(sql).all(...(parameters as unknown[]))),
        cohort: names(db.cohort.getCohortVariants({ panel_intervals, limit: 1000 }).data)
      }
    },
    isStale: async () =>
      db.database
        .prepare("SELECT value FROM cohort_summary_meta WHERE key = 'is_stale'")
        .pluck()
        .get() === '1',
    rebuild: async () => db.cohortSummary.rebuild(),
    endBounds: async () => {
      const meta = db.variants.getFilterOptions(caseId).columnMeta.find((m) => m.key === 'end_pos')!
      return { min: meta.min, max: meta.max, distinctCount: meta.distinctCount }
    },
    close: async () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

async function openPostgres(): Promise<Backend> {
  const schema = `varlens_test_0044_${randomBytes(4).toString('hex')}`
  const pool = new Pool({ connectionString: PG_URL, max: 3 })
  await pool.query(`CREATE SCHEMA "${schema}"`)
  const migrateTo = (last: string): Promise<unknown> =>
    new PostgresMigrationRunner(
      pool,
      schema,
      // The summary code the test seeds with writes the tables of 0046.
      POSTGRES_MIGRATIONS.filter(({ version }) => version <= last || version === '0046')
    ).migrate()
  await migrateTo('0043')
  let caseId = 0
  const summary = new PostgresCohortSummaryRepository()
  const withClient = async (run: (scope: never) => Promise<unknown>): Promise<void> => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await run({ schema, client } as never)
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  }
  const names = (rows: unknown): string[] =>
    (rows as Array<{ pos: number; alt: string }>).map(nameOf).sort()
  return {
    seed: async (rows) => {
      const created = await pool.query<{ id: string }>(
        `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build)
         VALUES ('old', '/old.vcf', 0, 0, 'GRCh38') RETURNING id`
      )
      caseId = Number(created.rows[0].id)
      for (const r of rows) {
        await pool.query(
          `INSERT INTO "${schema}".variants (case_id, chr, pos, ref, alt, variant_type, end_pos, gt_num)
           VALUES ($1, '1', $2, $3, $4, $5, $6, '0/1')`,
          [caseId, r.pos, r.ref, r.alt, r.type, r.end]
        )
      }
      await withClient((scope) => summary.rebuild(scope))
      await withClient((scope) =>
        summary.refreshColumnMetas({ ...(scope as object), caseId } as never)
      )
    },
    migrate: async () => void (await migrateTo('9999')),
    ends: async (table) => {
      const { rows } = await pool.query(`SELECT pos, alt, end_pos FROM "${schema}".${table}`)
      return Object.fromEntries(
        rows.map((r) => [nameOf(r), r.end_pos === null ? null : Number(r.end_pos)])
      )
    },
    inRegions: async (panel_intervals) => {
      const filter = { case_id: caseId, panel_intervals }
      const exported: unknown[] = []
      for await (const r of new PostgresExportRepository(pool, schema).streamVariantRows(filter)) {
        exported.push(r)
      }
      return {
        table: names(
          (await new PostgresVariantReadRepository(pool, schema).queryVariants(filter, 1000)).data
        ),
        export: names(exported),
        cohort: names(
          (
            await new PostgresCohortRepository(pool, schema).queryVariants({
              panel_intervals,
              limit: 1000
            })
          ).data
        )
      }
    },
    isStale: async () =>
      (await pool.query(`SELECT is_stale FROM "${schema}".cohort_summary_state WHERE id = 1`))
        .rows[0].is_stale as boolean,
    rebuild: () => withClient((scope) => summary.rebuild(scope)),
    endBounds: async () => {
      const options = await new PostgresVariantReadRepository(pool, schema).getFilterOptions(caseId)
      const meta = options.columnMeta.find((m) => m.key === 'end_pos')!
      return { min: meta.min, max: meta.max, distinctCount: meta.distinctCount }
    },
    close: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await pool.end()
    }
  }
}

function contract(open: () => Promise<Backend>): void {
  let backend: Backend
  beforeEach(async () => {
    backend = await open()
  }, 120_000)
  afterEach(() => backend.close(), 60_000)

  it('finds a stored deletion that reaches into a region, on every read path', async () => {
    await backend.seed(Object.values(STORED))
    const before = ['anchorOnly', 'longSv']
    expect(await backend.inRegions([EXON])).toEqual({
      table: before,
      export: before,
      cohort: before
    })

    await backend.migrate()
    // Few regions, and enough of them for the other query form of each backend.
    const elsewhere = Array.from({ length: 600 }, (_, i) => ({
      chr: '2',
      start: i * 10 + 1,
      end: i * 10 + 5
    }))
    for (const regions of [[EXON], [EXON, ...elsewhere]]) {
      expect(await backend.inRegions(regions)).toEqual({
        table: FOUND,
        export: FOUND,
        cohort: FOUND
      })
    }
  }, 120_000)

  it('stores what an import stores, and the summary what a rebuild gives', async () => {
    await backend.seed(Object.values(STORED))
    await backend.migrate()

    const expected = Object.fromEntries(
      Object.entries(STORED).map(([name, s]) => [name, s.end ?? sequenceEnd(s.pos, s.ref, s.alt)])
    )
    expect(expected).toMatchObject({ deletion: 1004, stopsShort: 999, snv: null, symbolic: null })
    expect(await backend.ends('variants')).toEqual(expected)
    expect(await backend.ends('cohort_variant_summary')).toEqual(expected)
    // Nothing to rebuild in the background.
    expect(await backend.isStale()).toBe(false)
    expect(await backend.endBounds()).toEqual({ min: 999, max: 5000, distinctCount: 6 })
    await backend.rebuild()
    expect(await backend.ends('cohort_variant_summary')).toEqual(expected)
  }, 120_000)

  it("asks for a rebuild when one carrier's file gave an END that is too low", async () => {
    await backend.seed([STORED.deletion, { ...STORED.deletion, end: 994 }])
    await backend.migrate()
    expect(await backend.isStale()).toBe(true)
    await backend.rebuild()
    expect(await backend.ends('cohort_variant_summary')).toEqual({ deletion: 1004 })
  }, 120_000)
}

describe('SQLite v63: end of variants with several reference bases', () => {
  contract(openSqlite)

  it('leaves the schema of a new database, and a second run changes nothing', () => {
    const db = new DatabaseService(':memory:')
    const schema = (): unknown[] =>
      db.database.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all()
    const fresh = schema()
    const caseId = db.cases.createCase('a', '/a.vcf', 0, 'GRCh38')
    db.database
      .prepare(
        "INSERT INTO variants (case_id, chr, pos, ref, alt, variant_type) VALUES (?, '1', 5, 'AC', 'A', 'indel')"
      )
      .run(caseId)
    const stamp = db.database.prepare('SELECT value FROM cohort_summary_meta WHERE key = ?').pluck()
    migrateSequenceEnds(db.database)
    const first = stamp.get(VARIANT_EDIT_STAMP_KEY)
    expect(first).toBeDefined() // open filter metadata is recomputed
    migrateSequenceEnds(db.database)
    expect(stamp.get(VARIANT_EDIT_STAMP_KEY)).toBe(first)
    expect(schema()).toEqual(fresh)
    // The suspended search trigger is back.
    expect(db.database.prepare('SELECT end_pos FROM variants').pluck().all()).toEqual([6])
    db.close()
  })
})
describe.skipIf(!RUN_POSTGRES)(
  'PostgreSQL 0044: end of variants with several reference bases',
  () => contract(openPostgres)
)
