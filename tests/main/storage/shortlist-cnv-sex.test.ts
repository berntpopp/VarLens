/**
 * The weighted shortlist scores a CNV against the copy number that is normal
 * for the case: one chrX in a male. SQLite always runs; the PostgreSQL half
 * (same rows, same expectation) needs VARLENS_RUN_POSTGRES_E2E=1.
 */
import { randomBytes } from 'node:crypto'

import Database from 'better-sqlite3-multiple-ciphers'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createRepositories } from '../../../src/main/database/createRepositories'
import { runMigrations } from '../../../src/main/database/migrations'
import { initializeSchema } from '../../../src/main/database/schema'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresExportRepository } from '../../../src/main/storage/postgres/PostgresExportRepository'
import { PostgresShortlistService } from '../../../src/main/storage/postgres/PostgresShortlistService'
import type { ShortlistConfig, ShortlistResult } from '../../../src/shared/types/shortlist'

/** chr, pos, sv_type, copy number */
const CALLS: ReadonlyArray<readonly [string, number, string, number | null]> = [
  ['chrX', 50_000_000, 'CNV', 1],
  ['chrX', 60_000_000, 'CNV', 2],
  ['chrX', 70_000_000, 'CNV', 0],
  ['chr7', 80_000_000, 'DEL', null]
]
const MALE = { 50_000_000: 0, 60_000_000: 0.66, 70_000_000: 1, 80_000_000: 0.66 }
const UNKNOWN = { 50_000_000: 0.66, 60_000_000: 0, 70_000_000: 1, 80_000_000: 0.66 }

const CONFIG: ShortlistConfig = {
  variantTypeScope: ['cnv'],
  baseFilters: {},
  topN: 10,
  rankConfig: {
    weights: { impact: 1, pathogenicity: 0, rarity: 0, clinvar: 0, phenotype: 0 }
  }
}

const impacts = (result: ShortlistResult): Record<number, number> =>
  Object.fromEntries(result.rows.map((r) => [Number(r.pos), r.rank_components.impact]))

function sqliteImpacts(sex: string | null): Record<number, number> {
  const db = new Database(':memory:')
  try {
    initializeSchema(db)
    runMigrations(db)
    db.prepare(
      `INSERT INTO cases (id, name, file_path, file_size, variant_count, created_at, genome_build)
       VALUES (1, 'cnv', '/tmp/cnv.vcf', 0, 0, 0, 'GRCh38')`
    ).run()
    if (sex !== null) {
      db.prepare(
        'INSERT INTO case_metadata (case_id, sex, created_at, updated_at) VALUES (1, ?, 0, 0)'
      ).run(sex)
    }
    for (const [chr, pos, svType, cn] of CALLS) {
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO variants (case_id, variant_type, chr, pos, ref, alt, sv_type)
           VALUES (1, 'cnv', ?, ?, 'N', '<CNV>', ?)`
        )
        .run(chr, pos, svType)
      db.prepare('INSERT INTO variant_cnv (variant_id, copy_number) VALUES (?, ?)').run(
        lastInsertRowid,
        cn
      )
    }
    return impacts(
      createRepositories(db).shortlistService.getShortlist(
        { caseId: 1, adHocConfig: CONFIG },
        () => null
      )
    )
  } finally {
    db.close()
  }
}

describe('weighted shortlist: CNV impact by case sex - SQLite', () => {
  it('scores chrX of a male against one copy', () => {
    expect(sqliteImpacts('male')).toEqual(MALE)
  })
  it('keeps the diploid scale without a recorded sex', () => {
    expect(sqliteImpacts(null)).toEqual(UNKNOWN)
  })
})

const RUN_PG = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

describe.skipIf(!RUN_PG)('weighted shortlist: CNV impact by case sex - PostgreSQL', () => {
  let schema: string
  let pool: Pool

  async function postgresImpacts(sex: string | null): Promise<Record<number, number>> {
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, genome_build)
       VALUES ($1, '/tmp/cnv.vcf', 0, 0, 'GRCh38') RETURNING id`,
      [`cnv-${String(sex)}`]
    )
    const caseId = Number(inserted.rows[0].id)
    if (sex !== null) {
      await pool.query(
        `INSERT INTO "${schema}".case_metadata (case_id, sex, created_at, updated_at)
         VALUES ($1, $2, 0, 0)`,
        [caseId, sex]
      )
    }
    for (const [chr, pos, svType, cn] of CALLS) {
      const row = await pool.query<{ id: string }>(
        `INSERT INTO "${schema}".variants (case_id, variant_type, chr, pos, ref, alt, sv_type)
         VALUES ($1, 'cnv', $2, $3, 'N', '<CNV>', $4) RETURNING id`,
        [caseId, chr, pos, svType]
      )
      await pool.query(
        `INSERT INTO "${schema}".variant_cnv (variant_id, copy_number) VALUES ($1, $2)`,
        [row.rows[0].id, cn]
      )
    }
    const service = new PostgresShortlistService({
      pool,
      schema,
      filterPresets: { getPreset: async () => null },
      rows: new PostgresExportRepository(pool, schema)
    })
    return impacts(await service.getShortlist({ caseId, adHocConfig: CONFIG }))
  }

  beforeAll(async () => {
    schema = `vt_shortlist_cnv_${randomBytes(4).toString('hex')}`
    const provisioner = new Client({ connectionString: PG_URL })
    await provisioner.connect()
    await provisioner.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
    await provisioner.end()
    pool = new Pool({ connectionString: PG_URL, max: 3 })
    await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
  }, 180_000)

  afterAll(async () => {
    if (pool) await pool.end()
    if (schema !== undefined) {
      const cleaner = new Client({ connectionString: PG_URL })
      await cleaner.connect()
      await cleaner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await cleaner.end()
    }
  }, 120_000)

  it('matches SQLite', async () => {
    expect(await postgresImpacts('male')).toEqual(MALE)
    expect(await postgresImpacts(null)).toEqual(UNKNOWN)
  })
})
