// @vitest-environment node
/**
 * A desktop burden run reads and tests its genes in batches: the real db-worker, statistics
 * workers and message ports, on a database file.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { AssociationDataBuilder } from '../../../src/main/database/AssociationDataBuilder'
import { DatabaseService } from '../../../src/main/database/DatabaseService'
import { DbPool } from '../../../src/main/database/DbPool'
import { InvalidParametersError } from '../../../src/main/ipc/errors'
import { AssociationEngine } from '../../../src/main/statistics/AssociationEngine'
import { finalizeAssociationResults } from '../../../src/main/statistics/finalize'
import { readAhead } from '../../../src/main/statistics/gene-batches'
import { computeGeneAssociation } from '../../../src/main/statistics/gene-tests'
import type { AssociationBatch } from '../../../src/main/statistics/types'
import { bundleWorker } from '../../utils/bundle-worker'
import { AssociationDataBuilder as WholeRunBuilder } from './support/association-build'
import { callsOf, CASES, CONFIG, GENES, VARIANTS, variantRow } from './support/streaming-fixture'

const statisticsWorker = vi.hoisted(() => ({ path: '' }))
vi.mock('../../../src/main/statistics/WorkerPool', async (importOriginal) => {
  const { WorkerPool } =
    await importOriginal<typeof import('../../../src/main/statistics/WorkerPool')>()
  return {
    WorkerPool: class extends WorkerPool {
      constructor(maxThreads?: number) {
        super(maxThreads, statisticsWorker.path)
      }
    }
  }
})

const INSERT =
  'INSERT INTO variants (case_id, chr, pos, ref, alt, gene_symbol, gt_num) VALUES (?, ?, ?, ?, ?, ?, ?)'
const { groupA_ids, groupB_ids } = CONFIG

describe('a burden run in batches (SQLite, real workers)', { timeout: 30_000 }, () => {
  let dir: string
  let pool: DbPool
  let writer: Database.Database

  beforeAll(async () => {
    statisticsWorker.path = await bundleWorker('src/main/statistics/worker.ts')
    const workerPath = await bundleWorker('src/main/workers/db-worker.ts')
    dir = mkdtempSync(join(tmpdir(), 'varlens-association-'))
    const path = join(dir, 'a.db')
    const service = new DatabaseService(path)
    for (const id of CASES) service.cases.createCase(`case${id}`, `/x${id}.vcf`, 1, 'GRCh38')
    service.close()
    writer = new Database(path)
    for (const row of VARIANTS) writer.prepare(INSERT).run(...row)
    pool = new DbPool()
    // One reader: a run that keeps it would block the next one.
    pool.init(path, undefined, { workerPath, maxThreads: 1 })
  }, 60_000)

  afterEach(() => {
    writer.prepare("DELETE FROM variants WHERE gene_symbol = 'LATE'").run()
    writer.prepare("UPDATE cases SET genome_build = 'GRCh38'").run()
  })

  afterAll(async () => {
    await pool.destroy()
    writer.close()
    rmSync(dir, { recursive: true, force: true })
  })

  /** No connection holds a snapshot any more: the checkpoint can empty the WAL file. */
  const walIsFree = (): boolean => {
    writer.prepare('UPDATE cases SET file_size = file_size + 1').run()
    const [{ busy }] = writer.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
    return busy === 0
  }

  it('gives the results of testing all genes at once', async () => {
    const onProgress = vi.fn()
    const actual = await new AssociationEngine(writer, onProgress, pool).run(CONFIG)

    const { genes, ...notes } = new WholeRunBuilder(writer).build(groupA_ids, groupB_ids, {}, [])
    const inTurn = [0, 1].flatMap((lane) => genes.filter((_, i) => i % 2 === lane))
    const expected = finalizeAssociationResults(
      inTurn.map((gene) => computeGeneAssociation(gene, 'beta_maf')),
      CONFIG,
      Date.now(),
      notes
    )
    expect(expected.results).toHaveLength(GENES)
    expect({ ...actual, elapsed_ms: 0 }).toEqual({ ...expected, elapsed_ms: 0 })
    expect(onProgress.mock.calls).toEqual(Array.from({ length: GENES }, (_, i) => [i + 1, GENES]))
    expect(walIsFree()).toBe(true)
  })

  it('lists genes with equal p-values by name, whatever the number of threads', async () => {
    const run = (max_threads: number): ReturnType<AssociationEngine['run']> =>
      new AssociationEngine(writer, undefined, pool).run({ ...CONFIG, max_threads })
    const [one, four] = [await run(1), await run(4)]
    expect({ ...four, config: null, elapsed_ms: 0 }).toEqual({
      ...one,
      config: null,
      elapsed_ms: 0
    })
    const order = one.results.map((r) => ({ p: r.fisher.p_value ?? 2, gene: r.gene_symbol }))
    expect(new Set(order.map(({ p }) => p)).size).toBeLessThan(GENES)
    expect(order).toEqual(
      [...order].sort((a, b) => a.p - b.p || (a.gene < b.gene ? -1 : Number(a.gene > b.gene)))
    )
  })

  it('cancel in the middle ends the threads, the reader and its transaction', async () => {
    const engine = new AssociationEngine(writer, () => engine.abort(), pool)
    const { results, warnings } = await engine.run(CONFIG)
    expect([results, warnings]).toEqual([[], ['Analysis cancelled']])
    expect(walIsFree()).toBe(true)
    expect((await new AssociationEngine(writer, undefined, pool).run(CONFIG)).results).toHaveLength(
      GENES
    )
  })

  it('cancel while the first genes are read gives a cancelled run', async () => {
    const engine = new AssociationEngine(writer, undefined, pool)
    const run = engine.run(CONFIG)
    engine.abort()
    expect((await run).warnings).toEqual(['Analysis cancelled'])
    expect(walIsFree()).toBe(true)
  })

  it('an error of the reader keeps its type, and the reader stays usable', async () => {
    writer.prepare("UPDATE cases SET genome_build = 'GRCh37' WHERE id = 1").run()
    const engine = new AssociationEngine(writer, undefined, pool)
    const error = await engine.run(CONFIG).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(InvalidParametersError)
    expect((error as Error).message).toMatch(/^Mixed genome builds/)
    expect(walIsFree()).toBe(true)
  })

  it('all batches come from one state of the database', () => {
    const reader = new Database(join(dir, 'a.db'))
    const expected = new WholeRunBuilder(reader).build(groupA_ids, groupB_ids, {}, ['age'])
    // An import commits when the run has read its cases and covariates, but not its genes.
    const prepare = reader.prepare.bind(reader)
    vi.spyOn(reader, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('AS total_genes')) {
        writer.prepare(INSERT).run(...variantRow(1, 9000, 'LATE'))
        writer.prepare("DELETE FROM variants WHERE gene_symbol = 'G99' AND case_id = 1").run()
      }
      return prepare(sql)
    })
    const read: AssociationBatch[] = []
    try {
      const builder = new AssociationDataBuilder(reader)
      for (const batch of builder.batches(groupA_ids, groupB_ids, {}, ['age'])) read.push(batch)
      expect(reader.inTransaction).toBe(false)
      expect(read.every((batch) => batch.genes.length <= 8)).toBe(true)
      const genes = read.flatMap((batch) => batch.genes.map((gene) => gene.gene_symbol))
      expect(genes).toEqual(expected.genes.map((gene) => gene.gene_symbol))
      expect(read.at(-1)!.genes.at(-1)).toMatchObject({
        gene_symbol: 'G99',
        groupA_carrier_count: 2
      })
    } finally {
      for (const row of callsOf(1, 99)) writer.prepare(INSERT).run(...row)
      reader.close()
    }
  })
})

describe('readAhead', () => {
  /** Counts the batches read and tells when the source was closed. */
  function source(count: number, callsPerBatch: number) {
    const state = { read: 0, closed: false }
    const info = { total_genes: count, samples: [], notes: { non_autosomal_variants: 0 } }
    const batches = (async function* (): AsyncGenerator<AssociationBatch> {
      try {
        for (; state.read < count;) {
          state.read++
          const calls = new Uint32Array(callsPerBatch * 3)
          yield { info, genes: [{ variant_mafs: [], calls }] } as unknown as AssociationBatch
        }
      } finally {
        state.closed = true
      }
    })()
    return { state, batches }
  }

  it('reads a run that fits to its end first, so the connection does not wait for the tests', async () => {
    const { state, batches } = source(20, 10)
    const ahead = readAhead(batches, () => false)
    await ahead.next()
    expect(state).toEqual({ read: 20, closed: true })
  })

  it('holds no more than the limit of a larger run, and gives every batch', async () => {
    const { state, batches } = source(100, 1000)
    const ahead = readAhead(batches, () => false, 50_000)
    let given = 0
    while ((await ahead.next()).done !== true) {
      given++
      expect(state.read - given).toBeLessThanOrEqual(5)
    }
    expect([given, state.closed]).toEqual([100, true])
  })

  it('stops reading after a cancel, but tells about the run first', async () => {
    const { state, batches } = source(100, 10)
    const ahead = readAhead(batches, () => true)
    expect((await ahead.next()).value!.info.total_genes).toBe(100)
    await ahead.return(undefined)
    expect(state).toEqual({ read: 1, closed: true })
  })
})
