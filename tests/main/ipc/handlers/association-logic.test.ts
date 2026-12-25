import { describe, expect, it, vi } from 'vitest'

import {
  assertDisjointGroups,
  runAssociationInProcess
} from '../../../../src/main/ipc/handlers/association-logic'
import { expandGene, packGenes, runSamples } from '../../../../src/main/statistics/contingency'
import { computeGeneAssociation } from '../../../../src/main/statistics/gene-tests'
import { finalizeAssociationResults } from '../../../../src/main/statistics/finalize'
import type {
  AssociationBatch,
  AssociationConfig,
  PackedGene
} from '../../../../src/main/statistics/types'
import { toPostgresFragment } from '../../../../src/main/storage/postgres/PostgresAssociationDataBuilder'

const CONFIG: AssociationConfig = {
  groupA_ids: [1, 2, 3, 4],
  groupB_ids: [5, 6, 7, 8],
  primary_test: 'fisher',
  weight_scheme: 'uniform',
  covariates: [],
  filters: {},
  max_threads: 1
}

function rows() {
  const out = []
  // GENE1: carriers only in group A; GENE2: one carrier per group
  for (const caseId of [1, 2, 3, 4]) {
    out.push({
      gene_symbol: 'GENE1',
      case_id: caseId,
      variant_key: '1:10:A:T',
      gt_num: '0/1',
      dosage: 1,
      gnomad_af: null,
      cadd: 20
    })
  }
  out.push({
    gene_symbol: 'GENE2',
    case_id: 1,
    variant_key: '2:20:C:G',
    gt_num: '0/1',
    dosage: 1,
    gnomad_af: 0.01,
    cadd: null
  })
  out.push({
    gene_symbol: 'GENE2',
    case_id: 5,
    variant_key: '2:20:C:G',
    gt_num: '1/1',
    dosage: 2,
    gnomad_af: 0.01,
    cadd: null
  })
  return out
}

const packed = () => packGenes(rows(), CONFIG.groupA_ids, CONFIG.groupB_ids, new Map())
const SAMPLES = runSamples(CONFIG.groupA_ids, CONFIG.groupB_ids, new Map())

/** A data builder's stream: one batch per entry of `batches`. */
async function* stream(
  batches: PackedGene[][] = [packed()],
  samples = SAMPLES
): AsyncGenerator<AssociationBatch> {
  const total_genes = batches.flat().length
  const info = { total_genes, samples, notes: { non_autosomal_variants: 2 } }
  for (const genes of batches) yield { info, genes }
}

describe('association-logic (web in-process runner)', () => {
  it('matches the desktop pipeline: per-gene tests + shared FDR/sort tail', async () => {
    const result = await runAssociationInProcess(CONFIG, () => stream(), { sliceMs: 0 })
    const expected = finalizeAssociationResults(
      packed().map((g) => computeGeneAssociation(expandGene(g, SAMPLES), 'uniform')),
      CONFIG,
      Date.now()
    )
    expect(result.results).toEqual(expected.results)
    expect(result.results[0].gene_symbol).toBe('GENE1')
    expect(result.results[0]).toMatchObject({ groupA_carriers: 4, groupB_carriers: 0 })
    expect(result.results[0].q_value).not.toBeNull()
  })

  it('reports progress per turn and stops on abort', async () => {
    const onProgress = vi.fn()
    const controller = new AbortController()
    onProgress.mockImplementation(() => controller.abort())
    const result = await runAssociationInProcess(CONFIG, () => stream(), {
      sliceMs: 0,
      progressIntervalMs: 0,
      onProgress,
      signal: controller.signal
    })
    expect(onProgress).toHaveBeenCalledWith({ completed: 1, total: 2 })
    expect(result.results).toEqual([])
    expect(result.warnings).toEqual(['Analysis cancelled'])
  })

  /** 60 genes of 1500 samples: a few hundred milliseconds of statistics. */
  const LARGE_SAMPLES = Array.from({ length: 1500 }, (_, i) => ({
    group: (i % 2) as 0 | 1,
    covariate_values: [20 + ((i * 7) % 60)]
  }))
  const largeRun = (): PackedGene[] =>
    Array.from({ length: 60 }, (_, g) => ({
      ...packed()[0],
      gene_symbol: `GENE${g}`,
      variant_mafs: Array(30).fill(0.01),
      variant_cadds: Array(30).fill(null),
      calls: Uint32Array.from(
        LARGE_SAMPLES.flatMap((_, i) =>
          Array.from({ length: 30 }, (_, v) => v)
            .filter((v) => (i * 31 + v * 17 + g) % 97 === 0)
            .flatMap((v) => [i, v, 1])
        )
      )
    }))

  it('lets other work run between genes, by elapsed time and not by gene count', async () => {
    const genes = largeRun()
    // The fastest of a few: the first is slower than the run, and so is any on a busy machine.
    let work = Infinity
    for (let i = 0; i < 4; i++) {
      const start = performance.now()
      for (const gene of genes) computeGeneAssociation(expandGene(gene, LARGE_SAMPLES), 'beta_maf')
      work = Math.min(work, performance.now() - start)
    }

    let turns = 0
    let running = true
    const tick = (): void => {
      turns++
      if (running) setImmediate(tick)
    }
    setImmediate(tick)
    const onProgress = vi.fn()
    const result = await runAssociationInProcess(
      { ...CONFIG, weight_scheme: 'beta_maf' },
      () => stream([genes], LARGE_SAMPLES),
      { onProgress, sliceMs: work / 20 }
    )
    running = false
    expect(result.results).toHaveLength(60)
    // A count of 25 genes per turn gives 3 turns whatever the genes cost.
    expect(turns).toBeGreaterThan(6)
    expect(onProgress).toHaveBeenLastCalledWith({ completed: 60, total: 60 })
  })

  it('keeps a gene whose tests throw, with a warning', async () => {
    const genes = packed()
    // A call of a sample that does not exist.
    const broken = { ...genes[1], calls: Uint32Array.of(99, 0, 1) }
    const result = await runAssociationInProcess(CONFIG, () => stream([[genes[0], broken]]))
    expect(result.results.map((r) => [r.gene_symbol, r.fisher.p_value === null])).toEqual([
      ['GENE1', false],
      ['GENE2', true]
    ])
    expect(result.warnings).toContainEqual(expect.stringMatching(/^GENE2: the tests failed/))
  })

  it('rejects overlapping groups with the desktop message', async () => {
    expect(() => assertDisjointGroups({ groupA_ids: [1, 2], groupB_ids: [2, 3] })).toThrow(
      'Groups overlap: case IDs 2 appear in both groups'
    )
    await expect(
      runAssociationInProcess({ ...CONFIG, groupB_ids: [1] }, () => stream())
    ).rejects.toThrow(/Groups overlap/)
  })

  it('no qualifying genes → empty result with a warning', async () => {
    const result = await runAssociationInProcess(CONFIG, () => stream([[]]))
    expect(result.warnings).toEqual(['No genes with qualifying variants'])
    expect(result.non_autosomal_variants).toBe(2)
  })
})

describe('toPostgresFragment', () => {
  it('numbers placeholders, maps NOCASE LIKE to ILIKE and qualifies extension tables', () => {
    const { sql, next } = toPostgresFragment(
      'v.gene_symbol IN (?, ?) AND v.consequence LIKE ? COLLATE NOCASE',
      3,
      '"s"'
    )
    expect(sql).toBe('v.gene_symbol IN ($3, $4) AND v.consequence ILIKE $5')
    expect(next).toBe(6)
    expect(
      toPostgresFragment('LEFT JOIN variant_cnv cnv ON cnv.variant_id = v.id', 1, '"s"').sql
    ).toBe('LEFT JOIN "s"."variant_cnv" cnv ON cnv.variant_id = v.id')
  })
})
