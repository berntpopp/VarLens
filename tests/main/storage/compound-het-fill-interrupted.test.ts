/**
 * The job that fills the compound-het index can be killed at any moment, and two servers
 * may run it at once: the index ends the same as after one run without a stop.
 *
 * The PostgreSQL half is gated by VARLENS_RUN_POSTGRES_E2E=1.
 */
import { randomBytes } from 'node:crypto'

import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { fillCompoundHetIndexStep } from '../../../src/main/database/compound-het-index'
import { lockSummaryForWrite } from '../../../src/main/storage/postgres/cohort-summary-lock'
import { fillCompoundHetIndexStep as fillPostgresIndexStep } from '../../../src/main/storage/postgres/compound-het-index-job'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresCohortSummaryRepository } from '../../../src/main/storage/postgres/PostgresCohortSummaryRepository'
import type { CompoundHetStep } from '../../../src/shared/sql/compound-het-fill-sql'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

const SIZE = { alone: 9, child: 7, rows: 25 }

/** Two trios with 40 variants a person; every tenth is there under a second type as well. */
const cohortSql = (cases: string, variants: string): string[] => {
  const people = [1, 2, 3, 4, 5, 6]
  const calls: string[] = []
  for (const person of people) {
    for (let n = 1; n <= 40; n++) {
      if ((n * 7 + person * 5) % 4 === 0) continue
      const types = n % 10 === 0 && person > 3 ? ['snv', 'indel'] : ['snv']
      const genotype = (n + person) % 9 === 0 ? '1/1' : '0/1'
      for (const type of types) {
        calls.push(
          `(${person}, '${(n % 3) + 1}', ${n}, 'A', 'C', '${type}', 'G${n % 6}', '${genotype}')`
        )
      }
    }
  }
  const members = people.map((id) => {
    const role = ['proband', 'father', 'mother'][(id - 1) % 3]
    return `(${Math.ceil(id / 3)}, ${id}, '${role}', '${role === 'proband' ? 'affected' : 'unaffected'}')`
  })
  return [
    `INSERT INTO ${cases} (id, name, file_path, file_size, created_at, genome_build, import_status)
       VALUES ${people.map((id) => `(${id}, 'C${id}', '/c', 0, 0, 'GRCh38', 'ready')`).join(', ')}`,
    `INSERT INTO ${variants} (case_id, chr, pos, ref, alt, variant_type, gene_symbol, gt_num)
       VALUES ${calls.join(', ')}`,
    `INSERT INTO analysis_groups (id, name, group_type, created_at, updated_at)
       VALUES (1, 'F1', 'family', 0, 0), (2, 'F2', 'family', 0, 0)`,
    `INSERT INTO analysis_group_members (group_id, case_id, role, affected_status)
       VALUES ${members.join(', ')}`,
    `UPDATE ${cases} SET variant_count = 40`,
    'DELETE FROM compound_het_changes'
  ]
}

/** What the index says, without slot numbers and row ids. */
const contentSql = (id: string): string => {
  const bit = (side: string): string => `(b.${side} >> (sl.slot % 32)) & 1`
  return `SELECT s.chr, s.pos, s.variant_type, b.gene_symbol, b.twin, sl.stage, sl.case_id, sl.group_id,
        ${bit('het')} AS het, ${bit('paternal')} AS paternal, ${bit('maternal')} AS maternal
      FROM compound_het_carriers b
      JOIN compound_het_slots sl ON sl.slot / 32 = b.word
      JOIN cohort_variant_summary s ON s.${id} = b.summary_id
      WHERE (b.het | b.paternal | b.maternal) >> (sl.slot % 32) & 1 = 1
      ORDER BY s.chr, s.pos, s.variant_type, b.gene_symbol, sl.case_id, sl.group_id`
}

const NUMBERED_ANEW = 'INSERT INTO compound_het_changes (case_id, group_id) VALUES (-1, -1)'

describe('a stopped fill of the compound-het index goes on where it was — SQLite', () => {
  it('also when a step dies before it is stored', async () => {
    const service = new DatabaseService(':memory:')
    const db = service.database
    for (const sql of cohortSql('cases', 'variants')) db.exec(sql)
    service.cohortSummary.rebuild()
    const step = (dies: boolean): Promise<CompoundHetStep> =>
      fillCompoundHetIndexStep(db, SIZE, async (work) =>
        db.transaction(() => {
          work()
          if (dies) throw new Error('killed')
        })()
      )
    while (!(await step(false)).done);
    const whole = db.prepare(contentSql('rowid')).all()
    expect(whole.length).toBeGreaterThan(200)

    db.exec(NUMBERED_ANEW)
    let kills = 0
    for (;;) {
      const died = await step(true).then(
        ({ done }) => !done,
        () => true
      )
      if (!died) break
      kills++
      await step(false)
    }
    expect(kills).toBeGreaterThan(20)
    expect(db.prepare(contentSql('rowid')).all()).toEqual(whole)
    service.close()
  })
})

describe.skipIf(!RUN)(
  'a stopped fill of the compound-het index goes on where it was — PostgreSQL',
  () => {
    const schema = `vt_het_kill_${randomBytes(4).toString('hex')}`
    /** The pools of two servers, and one to look with. */
    let servers: Pool[]
    let pool: Pool
    let whole: unknown[]
    const step = (server: Pool): Promise<CompoundHetStep> =>
      fillPostgresIndexStep({ pool: server, schema }, SIZE)

    beforeAll(async () => {
      const options = { connectionString: PG_URL, options: `-c search_path="${schema}",public` }
      pool = new Pool({ ...options, max: 2 })
      servers = [0, 1].map(() => new Pool({ ...options, max: 2, application_name: schema }))
      for (const server of servers) {
        // As createPostgresPool does.
        server.on('connect', (client) => client.on('error', () => undefined))
        server.on('error', () => undefined)
      }
      await pool.query(`CREATE SCHEMA "${schema}"`)
      await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
      for (const sql of cohortSql('cases_all', 'variants_all')) await pool.query(sql)
      const client = await pool.connect()
      await client.query('BEGIN')
      await new PostgresCohortSummaryRepository().rebuild({ schema, client: client as never })
      await client.query('COMMIT')
      client.release()
      while (!(await step(pool)).done);
      whole = (await pool.query(contentSql('id'))).rows
      expect(whole.length).toBeGreaterThan(200)
    }, 120_000)
    afterAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await Promise.all([...servers, pool].map((p) => p.end()))
    }, 60_000)

    it('also when its connection breaks in the middle of a step', async () => {
      await pool.query(NUMBERED_ANEW)
      let kills = 0
      let killAfterMs = 0
      for (;;) {
        const running = step(servers[0]).then(
          ({ done }) => done,
          () => (kills++, false)
        )
        // Later in each step than in the one before.
        killAfterMs = (killAfterMs + 3) % 40
        await new Promise((resolve) => setTimeout(resolve, killAfterMs))
        await pool.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1',
          [schema]
        )
        if (await running) break
      }
      expect(kills).toBeGreaterThan(5)
      expect((await pool.query(contentSql('id'))).rows).toEqual(whole)
    }, 60_000)

    it.each([
      ['waits for the lock', async (c: PoolClient) => lockSummaryForWrite(c, schema)],
      ['runs a statement', async (c: PoolClient) => c.query('LOCK TABLE compound_het_slots')]
    ])('at once, also while it %s', async (_, block) => {
      await pool.query(NUMBERED_ANEW)
      const other = await pool.connect()
      await other.query('BEGIN')
      await block(other)
      const stop = new AbortController()
      const fill = fillPostgresIndexStep({ pool: servers[0], schema }, SIZE, stop.signal)
      const settled = fill.then(
        () => undefined,
        () => undefined
      )
      await new Promise((resolve) => setTimeout(resolve, 600))
      const stopping = Date.now()
      stop.abort()
      // The one in the way goes only after a while.
      const inTheWay = setTimeout(() => void other.query('ROLLBACK'), 3_000)
      await settled
      expect(Date.now() - stopping).toBeLessThan(1_000)
      clearTimeout(inTheWay)
      await other.query('ROLLBACK')
      other.release()
    })

    it('also when two servers fill it at once, and one gives up', async () => {
      await pool.query(NUMBERED_ANEW)
      let steps = 0
      const fill = async (server: Pool, until: number): Promise<void> => {
        for (let empty = 0; empty < 5 && steps < until;) {
          // Done also means that the other one is at it.
          if ((await step(server)).done) empty++
          else [empty, steps] = [0, steps + 1]
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      }
      await Promise.all([fill(servers[0], 15), fill(servers[1], Infinity)])
      while (!(await step(servers[1])).done);
      expect((await pool.query(contentSql('id'))).rows).toEqual(whole)
    }, 60_000)
  }
)
