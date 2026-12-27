/**
 * Two people save different changes of the same record. Both saves have begun
 * before either has written: on PostgreSQL, two connections wait at a table
 * that a third one holds, the first of them between its comparison and its
 * write. Exactly one save is accepted, and the other one learns what is stored.
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { APP_BACKENDS, type AppBackend } from '../../utils/app-backends'
import { SAVE_KINDS, type SaveContext } from '../../utils/save-kinds'
import { ErrorCode, isIpcError, unwrapIpcResult } from '../../../src/shared/types/errors'
import {
  storedValueConflict,
  type StoredValueConflict
} from '../../../src/shared/types/expected-values'

const VARIANT = { chr: 'chr17', pos: 43100000, ref: 'A', alt: 'G', gene_symbol: 'BRCA1' }

/** Runs `start` while a table takes no writes, and lets go when `count` connections wait. */
async function heldBack<T>(table: string, count: number, start: () => T): Promise<T> {
  const gate = new Client({ connectionString: process.env.VARLENS_PG_URL })
  const observer = new Client({ connectionString: process.env.VARLENS_PG_URL })
  await Promise.all([gate.connect(), observer.connect()])
  try {
    const pid = (await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number
    await gate.query('BEGIN')
    // SHARE: reads and row locks pass, the write itself waits.
    await gate.query(`LOCK TABLE "${process.env.VARLENS_PG_SCHEMA}"."${table}" IN SHARE MODE`)
    const started = start()
    await expect
      .poll(
        async () => {
          const { rows } = await observer.query(
            `WITH RECURSIVE waiting(pid) AS (
               SELECT $1::int
               UNION
               SELECT a.pid FROM pg_stat_activity a
                 JOIN waiting w ON w.pid = ANY (pg_blocking_pids(a.pid))
             ) SELECT count(*)::int - 1 AS waiting FROM waiting`,
            [pid]
          )
          return rows[0].waiting as number
        },
        { timeout: 15_000, interval: 10 }
      )
      .toBeGreaterThanOrEqual(count)
    await gate.query('COMMIT')
    return started
  } finally {
    await Promise.all([gate.end(), observer.end()])
  }
}

/**
 * Here the second save takes no database lock to wait for the first: one server
 * queues annotations itself, and a transcript polls the lock of the summary.
 */
const WAITS_ELSEWHERE = ['case_variant_annotations', 'variant_annotations', 'variant_transcripts']

/** As JSON has it; what is null or missing means the same. */
const canonical = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null, (_, v: unknown) => v ?? undefined) ?? 'null')

/** A bulk change answers by variant. */
function conflictOf(error: unknown, variantId: number): StoredValueConflict | null {
  const conflict = storedValueConflict(error)
  const row = conflict?.stored?.[variantId]
  return row === undefined ? conflict : { ...conflict!, stored: row as Record<string, unknown> }
}

describe.each(APP_BACKENDS)('two saves at once: %s', (backend, start) => {
  let app: AppBackend
  let dir: string
  let count = 0

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-parallel-saves-'))
    app = await start()
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function newContext(): Promise<SaveContext> {
    count += 1
    // A variant of its own: global annotations belong to its coordinates.
    const coords = { ...VARIANT, pos: VARIANT.pos + count }
    const file = join(dir, `${count}.json`)
    writeFileSync(
      file,
      JSON.stringify({ samples: { S: { variants: [{ ...coords, gt_num: '0/1' }] } } })
    )
    const { caseId } = await app.importFile(file, `Case ${count}`)
    const page = unwrapIpcResult(await app.api.variants.query(caseId, {} as never, 0, 1))
    return { api: app.api, caseId, variantId: page.data[0].id, coords, unique: `Test ${count}` }
  }

  it.each(SAVE_KINDS)('$name', async ({ field, table, prepare }) => {
    const context = await newContext()
    const { variantId } = context
    const { expected, saves, outcomes, stored } = await prepare(context)
    const begin = (): Array<Promise<unknown>> =>
      saves.map(async (save) => {
        const answer = await save(expected)
        return isIpcError(answer) ? answer : 'saved'
      })
    const answers = await Promise.all(
      await (backend.includes('PostgreSQL')
        ? heldBack(table, WAITS_ELSEWHERE.includes(table) ? 1 : 2, begin)
        : begin())
    )

    expect(answers.filter((answer) => answer === 'saved')).toHaveLength(1)
    const winner = answers.indexOf('saved')
    expect(canonical(await stored())).toEqual(canonical(outcomes[winner]))
    const refused = answers[1 - winner]
    expect(refused).toMatchObject({ code: ErrorCode.STORED_VALUE_CHANGED })
    const conflict = conflictOf(refused, variantId)
    expect(canonical(conflict?.stored?.[field])).toEqual(canonical(outcomes[winner]))

    // With what is stored now, the refused change can be saved, unless the record is gone.
    if (conflict?.stored === null) return
    unwrapIpcResult((await saves[1 - winner]({ [field]: [conflict?.stored[field]] })) as never)
    expect(canonical(await stored())).toEqual(canonical(outcomes[1 - winner]))
  })

  it('a refused save is in no history', async () => {
    const { api, caseId, variantId } = await newContext()
    const classify = (acmg_classification: string, expected: unknown): Promise<unknown> =>
      api.annotations.upsertPerCase(caseId, variantId, { acmg_classification } as never, {
        acmg_classification: [expected]
      })
    const history = async (): Promise<unknown[]> => {
      const { data } = unwrapIpcResult(await api.audit.query({ limit: 1000 }))
      return data.filter((entry) => entry.action_type !== ('api_read' as never))
    }
    unwrapIpcResult((await classify('Benign', null)) as never)
    const before = await history()
    expect(before.length).toBeGreaterThan(0)
    expect(await classify('Pathogenic', null)).toMatchObject({
      code: ErrorCode.STORED_VALUE_CHANGED
    })
    expect(await history()).toEqual(before)
  })
})
