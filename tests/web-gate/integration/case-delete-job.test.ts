import { describe, expect, test } from 'vitest'
import { Pool } from 'pg'

import { JobRunner } from '../../../src/main/services/jobs/JobRunner'
import { PostgresCaseLifecycleRepository } from '../../../src/main/storage/postgres/PostgresCaseLifecycleRepository'
import type { Job } from '../../../src/shared/types/jobs'
import { PostgresCaseDeleteJobs } from '../../../src/web/server/jobs/case-delete-jobs'
import { runOnWeb, startWebDriver } from '../helpers/web-driver'

/**
 * Web case deletion runs the shared `case_delete` job
 * (src/shared/types/case-delete-job.ts) on lock-free Postgres phases
 * (blocking audit W-1): `cases:startDelete` returns a job id at once,
 * `jobs:get` reports progress, `cases:delete` runs the same job, and the
 * case vanishes from reads. Runs against the real Postgres stack in-process.
 */

const PG_URL = process.env.VARLENS_PG_URL ?? ''
const HAS_PG = PG_URL !== ''

async function seedCase(pool: Pool, schema: string, name: string, n: number): Promise<number> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO "${schema}".cases (name, file_path, file_size, created_at, variant_count)
       VALUES ($1, '/tmp/seed.vcf', 0, 0, $2) RETURNING id`,
    [name, n]
  )
  const caseId = Number(res.rows[0].id)
  await pool.query(
    `INSERT INTO "${schema}".variants (case_id, chr, pos, ref, alt, variant_type, gt_num)
       SELECT $1, '1', g, 'A', 'T', 'snv', '0/1' FROM generate_series(1, $2::int) g`,
    [caseId, n]
  )
  return caseId
}

/** [case id, user] of every audited deletion, plus any audited job poll. */
async function deletionAudit(pool: Pool, schema: string): Promise<unknown[]> {
  const rows = await pool.query<{ new_value: string; user_name: string | null }>(
    `SELECT new_value, user_name FROM varlens_audit.audit_log
      WHERE project_schema = $1 AND (entity_key LIKE 'cases:%elete%' OR entity_key = 'jobs:get')
      ORDER BY id`,
    [schema]
  )
  return rows.rows.map((row) => [
    (JSON.parse(row.new_value) as { case_id?: number }).case_id,
    row.user_name
  ])
}

async function waitForJob(
  api: (domain: string, method: string, ...args: unknown[]) => Promise<{ json: () => unknown }>,
  jobId: string
): Promise<Job> {
  for (let i = 0; i < 200; i++) {
    const job = (await api('jobs', 'get', jobId)).json() as Job | null
    if (job !== null && ['completed', 'failed', 'cancelled'].includes(job.status)) return job
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`job ${jobId} did not finish`)
}

describe.skipIf(!HAS_PG)('case_delete job (web/Postgres)', () => {
  test('cases:startDelete returns a job id; the job completes and the case is gone', async () => {
    const driver = await startWebDriver()
    const pool = new Pool({ connectionString: PG_URL, max: 2 })
    try {
      const doomed = await seedCase(pool, driver.schema, 'doomed', 2500)
      const keeper = await seedCase(pool, driver.schema, 'keeper', 10)

      const started = await driver.api('cases', 'startDelete', { mode: 'ids', ids: [doomed] })
      expect(started.statusCode, started.body).toBe(200)
      const { jobId } = started.json() as { jobId: string }
      expect(typeof jobId).toBe('string')

      const job = await waitForJob(driver.api, jobId)
      expect(job, JSON.stringify(job)).toMatchObject({
        kind: 'case_delete',
        status: 'completed',
        params: { mode: 'ids', ids: [doomed] },
        progress: { current: 1, total: 1, message: 'finalizing' }
      })

      const list = await driver.api('cases', 'list')
      const ids = (list.json() as Array<{ id: number }>).map((c) => Number(c.id))
      expect(ids).toContain(keeper)
      expect(ids).not.toContain(doomed)

      const stored = await pool.query(
        `SELECT 1 FROM "${driver.schema}".variants_all WHERE case_id = $1 LIMIT 1`,
        [doomed]
      )
      expect(stored.rows).toHaveLength(0)

      const jobs = await driver.api('jobs', 'list', { kind: 'case_delete' })
      expect((jobs.json() as Job[]).map((j) => j.id)).toContain(jobId)

      // One row per deleted case, naming case and user; job polls are not audited.
      expect(await deletionAudit(pool, driver.schema)).toEqual([[doomed, 'web-gate-admin']])
    } finally {
      await pool.end()
      await driver.close()
    }
  }, 60_000)

  test('cases:delete, deleteBatch and deleteAll report how many cases the job deleted', async () => {
    const driver = await startWebDriver()
    const pool = new Pool({ connectionString: PG_URL, max: 2 })
    try {
      const a = await seedCase(pool, driver.schema, 'a', 100)
      const b = await seedCase(pool, driver.schema, 'b', 100)
      const c = await seedCase(pool, driver.schema, 'c', 100)

      const remove = (method: string, ...args: unknown[]): Promise<unknown> =>
        runOnWeb(driver, 'case-delete', method, args)
      expect(await remove('delete', a)).toEqual({ deleted: 1, cancelled: false })
      expect(await remove('deleteBatch', [b, c])).toEqual({ deleted: 2, cancelled: false })

      const remaining = await pool.query(`SELECT id FROM "${driver.schema}".cases_all`)
      expect(remaining.rows).toHaveLength(0)

      const all = [
        await seedCase(pool, driver.schema, 'd', 10),
        await seedCase(pool, driver.schema, 'e', 10)
      ]
      expect(await remove('deleteAll')).toEqual({ deleted: 2, cancelled: false })
      expect(await deletionAudit(pool, driver.schema)).toEqual(
        [a, b, c, ...all].map((id) => [id, 'web-gate-admin'])
      )
    } finally {
      await pool.end()
      await driver.close()
    }
  }, 60_000)

  test('a case is deleted with its audit row or not at all, across restarts', async () => {
    const driver = await startWebDriver()
    const pool = new Pool({ connectionString: PG_URL, max: 3 })
    const restart = (): PostgresCaseDeleteJobs =>
      new PostgresCaseDeleteJobs({
        lifecycle: new PostgresCaseLifecycleRepository(pool, driver.schema),
        runner: new JobRunner()
      })
    const stored = async (): Promise<unknown[]> =>
      (
        await pool.query(
          `SELECT c.name, c.import_status, count(v.id)::int AS variants
             FROM "${driver.schema}".cases_all c
             LEFT JOIN "${driver.schema}".variants_all v ON v.case_id = c.id GROUP BY c.id`
        )
      ).rows
    try {
      const caseId = await seedCase(pool, driver.schema, 'kept', 50)
      const whole = [{ name: 'kept', import_status: 'ready', variants: 50 }]
      // The audit table refuses every row of this project (dropped with the schema).
      await pool.query(
        `CREATE FUNCTION "${driver.schema}".refuse_audit() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$`
      )
      await pool.query(
        `CREATE TRIGGER "refuse_${driver.schema}" BEFORE INSERT ON varlens_audit.audit_log
           FOR EACH ROW WHEN (NEW.project_schema = '${driver.schema}')
           EXECUTE FUNCTION "${driver.schema}".refuse_audit()`
      )
      expect(await runOnWeb(driver, 'case-delete', 'delete', [caseId])).toMatchObject({
        code: 'UNKNOWN',
        message: 'internal server error'
      })
      expect(await stored()).toEqual(whole)
      expect(await restart().resumePending()).toBeUndefined()
      expect(await stored()).toEqual(whole)
      await pool.query(`DROP FUNCTION "${driver.schema}".refuse_audit() CASCADE`)

      // Stopped between hiding and purging: the row is there before the purge is.
      const lifecycle = new PostgresCaseLifecycleRepository(pool, driver.schema)
      const stopped = AbortSignal.abort()
      await expect(lifecycle.deleteCase(caseId, { signal: stopped })).rejects.toThrow('interrupted')
      expect(await deletionAudit(pool, driver.schema)).toEqual([[caseId, null]])
      expect(await stored()).toMatchObject([{ import_status: 'deleting', variants: 50 }])
      await (await restart().resumePending())!.result
      expect(await stored()).toEqual([])
      expect(await deletionAudit(pool, driver.schema)).toEqual([[caseId, null]])
    } finally {
      await pool.query(`DROP FUNCTION IF EXISTS "${driver.schema}".refuse_audit() CASCADE`)
      await pool.end()
      await driver.close()
    }
  }, 60_000)

  test('an overwrite names both cases', async () => {
    const driver = await startWebDriver()
    const pool = new Pool({ connectionString: PG_URL, max: 2 })
    try {
      const old = await seedCase(pool, driver.schema, 'HG001', 5)
      const next = await seedCase(pool, driver.schema, `HG001 (replacing #${old})`, 5)
      await new PostgresCaseLifecycleRepository(pool, driver.schema).deleteCase(old, {
        successor: { id: next, name: 'HG001' }
      })
      const rows = await pool.query<{ new_value: string }>(
        `SELECT new_value FROM varlens_audit.audit_log WHERE project_schema = $1`,
        [driver.schema]
      )
      expect(rows.rows.map((row) => JSON.parse(row.new_value) as unknown)).toContainEqual({
        success: true,
        method: 'cases:delete',
        case_id: old,
        replacement_case_id: next
      })
    } finally {
      await pool.end()
      await driver.close()
    }
  }, 60_000)

  test('validation: unknown case 404, bad target 400, unknown job null, cancel no-op', async () => {
    const driver = await startWebDriver()
    try {
      const missing = await driver.api('cases', 'delete', 987654)
      expect(missing.statusCode, missing.body).toBe(404)

      const badTarget = await driver.api('cases', 'startDelete', { mode: 'ids', ids: [] })
      expect(badTarget.statusCode).toBe(400)

      const unknown = await driver.api('jobs', 'get', 'NOSUCHJOB')
      expect(unknown.statusCode).toBe(200)
      expect(unknown.json()).toBeNull()

      const cancel = await driver.api('jobs', 'cancel', 'NOSUCHJOB')
      expect(cancel.json()).toEqual({ requested: false })
    } finally {
      await driver.close()
    }
  }, 60_000)
})
