// @vitest-environment node
/**
 * WorkerPool against real worker threads (#545): a fixture with the statistics
 * worker's protocol that exits once its batch is posted, like worker.ts does.
 */
import { describe, it, expect, vi } from 'vitest'
import { resolve } from 'node:path'

vi.mock('../../../src/main/services/MainLogger', () => ({
  mainLogger: { error: () => {}, warn: () => {}, info: () => {} }
}))

import { WorkerPool } from '../../../src/main/statistics/WorkerPool'
import type { AssociationBatch, PackedGene } from '../../../src/main/statistics/types'

const FIXTURE = resolve(__dirname, '../../fixtures/statistics/fake-statistics-worker.mjs')
const genes = (...names: string[]): PackedGene[] =>
  names.map((gene_symbol) => ({ gene_symbol }) as PackedGene)
const many = (n: number) => genes(...Array.from({ length: n }, (_, i) => `G${i}`))
/** The genes in batches of `size`; `ended` tells when the reader was closed. */
function batched(all: PackedGene[], size = 100) {
  const source = { ended: false }
  const info = { total_genes: all.length, samples: [], notes: { non_autosomal_variants: 0 } }
  const batches = (async function* (): AsyncGenerator<AssociationBatch> {
    try {
      for (let i = 0; i < Math.max(1, all.length); i += size)
        yield { info, genes: all.slice(i, i + size) }
    } finally {
      source.ended = true
    }
  })()
  return Object.assign(source, { batches })
}
const symbols = ({ results }: Awaited<ReturnType<WorkerPool['run']>>) =>
  results.map((r) => r.gene_symbol)

describe('WorkerPool', { timeout: 10_000 }, () => {
  it('resolves one result per gene for a single worker', async () => {
    const run = await new WorkerPool(4, FIXTURE).run(batched(genes('G0')).batches, 'uniform')
    expect(symbols(run)).toEqual(['G0'])
  })

  it('without genes it starts no worker', async () => {
    const pool = new WorkerPool(4, '/no/such/worker.mjs')
    const { info, results } = await pool.run(batched([]).batches, 'uniform')
    expect([info.total_genes, results]).toEqual([0, []])
  })

  it('resolves one result per gene across several workers', async () => {
    const onProgress = vi.fn()
    const { batches } = batched(many(25), 3)
    const run = await new WorkerPool(4, FIXTURE).run(batches, 'uniform', onProgress)
    expect(new Set(symbols(run)).size).toBe(25)
    expect(onProgress).toHaveBeenCalledTimes(25)
    expect(onProgress).toHaveBeenLastCalledWith(25, 25)
  })

  it('the order of the results depends on the thread count, not on the batches or the timing', async () => {
    // As if gene i had gone to thread i % 4: ties in the p-value show in this order.
    const expected = [0, 1, 2, 3].flatMap((lane) =>
      Array.from({ length: 50 }, (_, i) => i)
        .filter((i) => i % 4 === lane)
        .map((i) => `G${i}`)
    )
    for (const size of [1, 7, 50]) {
      const { batches } = batched(many(50), size)
      expect(symbols(await new WorkerPool(4, FIXTURE).run(batches, 'uniform'))).toEqual(expected)
    }
  })

  it('returns a row for a gene whose tests failed instead of dropping it', async () => {
    const failing = {
      gene_symbol: 'FAIL',
      groupA_carrier_count: 3,
      groupA_non_carrier_count: 7,
      groupB_carrier_count: 1,
      groupB_non_carrier_count: 9,
      variant_mafs: [0.1, 0.1]
    } as unknown as PackedGene
    const { batches } = batched([failing, ...genes('G0')])
    const run = await new WorkerPool(4, FIXTURE).run(batches, 'uniform')
    expect(symbols(run).sort()).toEqual(['FAIL', 'G0'])
    expect(run.results.find((r) => r.gene_symbol === 'FAIL')).toMatchObject({
      n_variants: 2,
      groupA_carriers: 3,
      groupB_total: 10,
      fisher: { p_value: null },
      logistic_burden: { p_value: null, warning: 'GENE_FAILED' }
    })
  })

  it('rejects when a worker exits non-zero instead of returning partial results', async () => {
    const source = batched([...many(30), ...genes('CRASH'), ...many(30)], 2)
    await expect(new WorkerPool(4, FIXTURE).run(source.batches, 'uniform')).rejects.toThrow(
      /exited with code 3/
    )
    expect(source.ended).toBe(true)
  })

  it('rejects with the error of the reader', async () => {
    const batches = (async function* (): AsyncGenerator<AssociationBatch> {
      yield (await batched(many(30), 5).batches.next()).value as AssociationBatch
      throw new Error('disk I/O error')
    })()
    await expect(new WorkerPool(4, FIXTURE).run(batches, 'uniform')).rejects.toThrow('disk I/O')
  })

  it('abort() terminates workers that never answer and settles the run', async () => {
    const pool = new WorkerPool(4, FIXTURE)
    const source = batched(genes('HANG', ...Array<string>(30).fill('HANG')), 1)
    const run = pool.run(source.batches, 'uniform')
    await new Promise((r) => setTimeout(r, 100))
    pool.abort()
    expect((await run).results).toEqual([])
    expect(source.ended).toBe(true)
  })
})
