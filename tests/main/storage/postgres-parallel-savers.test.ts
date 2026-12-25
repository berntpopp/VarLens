/**
 * Several programs (web servers, desktop apps) share one PostgreSQL workspace.
 * Each has its own pool here, so nothing but the database keeps them apart.
 *
 * Gated by VARLENS_RUN_POSTGRES_E2E=1.
 */
import { randomBytes } from 'node:crypto'

import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { StoredValueChangedError } from '../../../src/main/database/errors'
import { createPostgresWriteExecutor } from '../../../src/main/storage/postgres/create-write-executor'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import type {
  StorageWriteExecutor,
  StorageWriteTask
} from '../../../src/main/storage/write-executor'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'

const RUN = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL = process.env.VARLENS_PG_URL
const PROGRAMS = 4

describe.skipIf(!RUN)('programs that share a PostgreSQL workspace', () => {
  const schema = `varlens_test_savers_${Date.now()}_${randomBytes(4).toString('hex')}`
  let pools: Pool[]
  let programs: StorageWriteExecutor[]
  let caseId: number
  let variantId: number

  beforeAll(async () => {
    pools = Array.from(
      { length: PROGRAMS },
      () =>
        new Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` })
    )
    await pools[0].query(`CREATE SCHEMA "${schema}"`)
    await new PostgresMigrationRunner(pools[0], schema, POSTGRES_MIGRATIONS).migrate()
    programs = pools.map((pool) => createPostgresWriteExecutor(pool, schema))
  }, 120_000)

  afterAll(async () => {
    await pools[0].query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await Promise.all(pools.map((pool) => pool.end()))
  }, 60_000)

  const value = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    Object.values((await pools[0].query(sql, params)).rows[0] ?? { none: null })[0] as T

  beforeEach(async () => {
    caseId = await value(
      `INSERT INTO cases (name, file_path, file_size, created_at, genome_build)
         VALUES ($1, '/x.json', 0, 0, 'GRCh38') RETURNING id`,
      [randomBytes(8).toString('hex')]
    )
    variantId = Number(
      await value(
        `INSERT INTO variants (case_id, chr, pos, ref, alt, variant_type, gene_symbol, gt_num)
           VALUES ($1, '1', $1, 'A', 'T', 'snv', 'GENE1', '0/1') RETURNING id`,
        [caseId]
      )
    )
  })

  const entries = (): Promise<number> =>
    value('SELECT count(*)::int FROM varlens_audit.audit_log WHERE project_schema = $1', [schema])

  /** Lets go of `table` once `count` other connections wait for it or for each other. */
  async function heldBack<T>(table: string, count: number, start: () => T): Promise<T> {
    const gate = await pools[0].connect()
    try {
      const pid = (await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number
      await gate.query('BEGIN')
      await gate.query(`LOCK TABLE ${table} IN SHARE MODE`)
      const started = start()
      const waiting = (): Promise<number> =>
        value(
          `WITH RECURSIVE waiting(pid) AS (
             SELECT $1::int
             UNION
             SELECT a.pid FROM pg_stat_activity a
               JOIN waiting w ON w.pid = ANY (pg_blocking_pids(a.pid))
           ) SELECT count(*)::int - 1 FROM waiting`,
          [pid]
        )
      await expect.poll(waiting, { timeout: 15_000, interval: 10 }).toBeGreaterThanOrEqual(count)
      await gate.query('COMMIT')
      return started
    } finally {
      gate.release()
    }
  }

  const perCase = (updates: object, expected?: ExpectedValues): StorageWriteTask => ({
    type: 'annotations:upsertPerCaseWithAudit',
    params: [caseId, variantId, updates],
    expected
  })
  const bulk = (updates: object, expected: ExpectedValues): StorageWriteTask => ({
    type: 'annotations:batchUpsertPerCaseWithAudit',
    params: [caseId, [variantId], updates],
    expectedByVariant: { [variantId]: expected }
  })
  const global = (updates: object, expected?: ExpectedValues): StorageWriteTask => ({
    type: 'annotations:upsertGlobalWithAudit',
    params: [{ chr: '1', pos: caseId, ref: 'A', alt: 'T', genome_build: 'GRCh38' }, updates],
    expected
  })
  const [BENIGN, PATHOGENIC] = [
    { acmg_classification: 'Benign' },
    { acmg_classification: 'Pathogenic' }
  ]

  // Held at the table itself: the first save has compared, and cannot write yet.
  it.each([
    ['one variant', perCase, perCase],
    ['a bulk change and one variant', bulk, perCase],
    ['two bulk changes', bulk, bulk],
    ['a global class', global, global]
  ] as const)('one of two classes is stored: %s', async (_, first, second) => {
    // The very first class, then a change of a stored one.
    for (const seen of [null, 'Likely pathogenic']) {
      if (seen !== null) await programs[2].execute(first({ acmg_classification: seen }, {}))
      const table = first === global ? 'variant_annotations' : 'case_variant_annotations'
      const key = first === global ? ['pos', caseId] : ['variant_id', variantId]
      const before = await entries()
      const expected = { acmg_classification: [seen, 'none of these'] }
      const answers = await Promise.all(
        await heldBack(table, 2, () => [
          programs[0].execute(first(BENIGN, expected)).catch((error: unknown) => error),
          programs[1].execute(second(PATHOGENIC, expected)).catch((error: unknown) => error)
        ])
      )
      const refused = answers.filter((answer) => answer instanceof StoredValueChangedError)
      expect(refused).toHaveLength(1)
      const stored = await value(`SELECT acmg_classification FROM ${table} WHERE ${key[0]} = $1`, [
        key[1]
      ])
      expect(stored).toBe(answers[0] === refused[0] ? 'Pathogenic' : 'Benign')
      // Only the accepted save is in the history.
      expect(await entries()).toBe(before + 1)
    }
  })

  describe('many savers at random', () => {
    interface Record_ {
      name: string
      /** Adds the token to what the saver has read. */
      save: (seen: string[], token: string) => StorageWriteTask
      /** What a refusal or a read says, as tokens. */
      read: () => Promise<string[]>
      conflict: (stored: Record<string, unknown>) => string[]
    }
    const words = (text: unknown): string[] =>
      String(text ?? '')
        .split(' ')
        .filter(Boolean)
    const textRecord = (
      name: string,
      field: string,
      task: (text: string, expected: ExpectedValues) => StorageWriteTask,
      sql: string,
      id: number
    ): Record_ => ({
      name,
      save: (seen, token) =>
        task([...seen, token].join(' '), { [field]: [seen.join(' ') || null] }),
      read: async () => words(await value(sql, [id])),
      conflict: (stored) => words(stored[field])
    })

    async function records(): Promise<Record_[]> {
      const run = async (task: object): Promise<number> =>
        ((await programs[0].execute(task as StorageWriteTask)) as { id: number }).id
      const unique = randomBytes(6).toString('hex')
      const panel = await run({
        type: 'panels:create',
        params: [{ name: unique, source: 'custom' }]
      })
      const list = await run({ type: 'gene-lists:create', params: [unique] })
      const metric = await run({
        type: 'case-metrics:createDefinition',
        params: [unique, 'text', 'x', 'qc']
      })
      const genes = (tokens: string[]): Array<{ hgncId: string; symbol: string }> =>
        tokens.map((symbol) => ({ hgncId: `HGNC:${symbol.slice(1)}`, symbol }))
      const annotation = (column: string): string =>
        `SELECT ${column} FROM case_variant_annotations WHERE variant_id = $1`
      return [
        textRecord(
          'comment on a variant',
          'per_case_comment',
          (per_case_comment, expected) => perCase({ per_case_comment }, expected),
          annotation('per_case_comment'),
          variantId
        ),
        // The same row, another field: neither save knows of the other one.
        {
          ...textRecord(
            'evidence of a variant',
            'acmg_evidence',
            (acmg_evidence, expected) => bulk({ acmg_evidence }, expected),
            annotation('acmg_evidence'),
            variantId
          ),
          conflict: (stored) => words((stored[variantId] as Record<string, unknown>).acmg_evidence)
        },
        textRecord(
          'global comment',
          'global_comment',
          (global_comment, expected) => global({ global_comment }, expected),
          'SELECT global_comment FROM variant_annotations WHERE pos = $1',
          caseId
        ),
        ...(['notes', 'date_of_birth'] as const).map((field) =>
          textRecord(
            `${field} of a case`,
            field,
            (text, expected) => ({
              type: 'case-metadata:upsert',
              params: [caseId, { [field]: text }],
              expected
            }),
            `SELECT ${field} FROM case_metadata WHERE case_id = $1`,
            caseId
          )
        ),
        textRecord(
          'external id',
          'id_value',
          (text, expected) => ({
            type: 'case-metadata:upsertExternalId',
            params: [caseId, 'LIMS', text],
            expected
          }),
          'SELECT id_value FROM case_external_ids WHERE case_id = $1',
          caseId
        ),
        textRecord(
          'metric',
          'text_value',
          (text_value, expected) => ({
            type: 'case-metrics:upsert',
            params: [caseId, metric, { text_value }],
            expected
          }),
          'SELECT text_value FROM case_metrics WHERE metric_id = $1',
          metric
        ),
        {
          name: 'genes of a panel',
          save: (seen, token) => ({
            type: 'panels:update',
            params: [panel, { genes: genes([...seen, token]) }],
            expected: { genes: [genes(seen)] }
          }),
          read: async () =>
            value('SELECT coalesce(array_agg(symbol), $2) FROM panel_genes WHERE panel_id = $1', [
              panel,
              []
            ]),
          conflict: (stored) => (stored.genes as Array<{ symbol: string }>).map((g) => g.symbol)
        },
        {
          name: 'gene list',
          save: (seen, token) => ({
            type: 'gene-lists:setGenes',
            params: [list, [...seen, token]],
            expected: { genes: [seen] }
          }),
          read: async () =>
            value(
              'SELECT coalesce(array_agg(gene_symbol), $2) FROM gene_list_items WHERE gene_list_id = $1',
              [list, []]
            ),
          conflict: (stored) => stored.genes as string[]
        }
      ]
    }

    it('loses no accepted save', async () => {
      const all = await records()
      const accepted = new Map(all.map(({ name }) => [name, new Set<string>()]))
      let refusals = 0
      const saver = async (number: number): Promise<void> => {
        for (let turn = 0; turn < 12; turn += 1) {
          const record = all[Math.floor(Math.random() * all.length)]
          const token = `T${number * 100 + turn}`
          let seen = await record.read()
          for (;;) {
            const program = programs[Math.floor(Math.random() * PROGRAMS)]
            const refused = await program.execute(record.save(seen, token)).then(
              () => null,
              (error: unknown) => {
                if (error instanceof StoredValueChangedError) return error
                throw error
              }
            )
            if (refused === null) break
            refusals += 1
            // The answer is enough to go on: no other read.
            const now = record.conflict(refused.details.stored!)
            expect(now, record.name).not.toEqual(seen)
            seen = now
          }
          accepted.get(record.name)!.add(token)
          expect(await record.read(), record.name).toContain(token)
        }
      }
      await Promise.all(Array.from({ length: 16 }, (_, number) => saver(number + 1)))

      for (const record of all) {
        expect((await record.read()).sort(), record.name).toEqual(
          [...accepted.get(record.name)!].sort()
        )
      }
      // Otherwise they never met, and the test shows nothing.
      expect(refusals).toBeGreaterThan(20)
    }, 120_000)

    it('merges what nobody has to compare', async () => {
      const COUNT = 12
      const at = (index: number): StorageWriteExecutor => programs[index % PROGRAMS]
      const create = async (task: object): Promise<number> =>
        ((await programs[0].execute(task as StorageWriteTask)) as { id: number }).id
      const numbers = Array.from({ length: COUNT }, (_, index) => index)
      const unique = randomBytes(6).toString('hex')
      const ids = { cohorts: [] as number[], tags: [] as number[] }
      for (const n of numbers) {
        const name = `${unique} ${n}`
        ids.cohorts.push(await create({ type: 'case-metadata:createCohort', params: [{ name }] }))
        ids.tags.push(await create({ type: 'tags:create', params: [name, '#112233'] }))
      }
      const tasks = numbers.flatMap((n): StorageWriteTask[] => [
        { type: 'case-metadata:assignCohort', params: [caseId, ids.cohorts[n]] },
        { type: 'tags:assignVariantTag', params: [caseId, variantId, ids.tags[n]] },
        {
          type: 'case-metadata:assignHpoTerm',
          params: [caseId, `HP:${String(n).padStart(7, '0')}`, `Term ${n}`]
        },
        perCase([{ starred: true }, BENIGN, { per_case_comment: 'Ann' }][n % 3])
      ])
      await Promise.all(
        tasks
          .map((task) => ({ task, order: Math.random() }))
          .sort((a, b) => a.order - b.order)
          .map(({ task }, index) => at(index).execute(task))
      )

      const count = (table: string): Promise<number> =>
        value(`SELECT count(*)::int FROM ${table} WHERE case_id = $1`, [caseId])
      expect(await count('case_cohort_links')).toBe(COUNT)
      expect(await count('variant_tags')).toBe(COUNT)
      expect(await count('case_hpo_terms')).toBe(COUNT)
      const { rows } = await pools[0].query(
        `SELECT starred::int, acmg_classification, per_case_comment
           FROM case_variant_annotations WHERE variant_id = $1`,
        [variantId]
      )
      expect(rows).toEqual([{ starred: 1, ...BENIGN, per_case_comment: 'Ann' }])
    }, 60_000)
  })
})
