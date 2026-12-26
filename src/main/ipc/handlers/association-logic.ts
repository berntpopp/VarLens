/**
 * Backend-neutral gene-burden association run, used by the web server
 * (Postgres). Desktop keeps its worker-thread AssociationEngine; both share
 * the contingency builder, the per-gene tests and the FDR/sort tail, so the
 * numbers are identical.
 *
 * The per-gene tests run in-process here. The run yields to the event loop
 * every few milliseconds of work, so other requests wait for one short stretch
 * (or one gene, if that takes longer), and checks the abort signal per gene.
 */
import { mainLogger } from '../../services/MainLogger'
import { expandGene } from '../../statistics/contingency'
import { finalizeAssociationResults, emptyAssociationResults } from '../../statistics/finalize'
import { readAhead } from '../../statistics/gene-batches'
import { computeGeneAssociation, failedGeneAssociation } from '../../statistics/gene-tests'
import { createTimeSlice, DEFAULT_SLICE_MS } from '../../statistics/time-slice'
import type {
  AssociationBatch,
  AssociationConfig,
  AssociationResults,
  AssociationRunInfo,
  GeneAssociationResult,
  PackedGene,
  RunSample,
  WeightScheme
} from '../../statistics/types'

/** Each progress report is one event on the caller's stream: ten per second are enough. */
const DEFAULT_PROGRESS_INTERVAL_MS = 100

export interface InProcessAssociationOptions {
  signal?: AbortSignal
  onProgress?: (progress: { completed: number; total: number }) => void
  /** Work per event-loop turn in milliseconds (0: one gene per turn). */
  sliceMs?: number
  /** Shortest time between two progress reports; the last one always comes. */
  progressIntervalMs?: number
}

/** Same guard (and message) as the desktop handler. */
export function assertDisjointGroups(
  config: Pick<AssociationConfig, 'groupA_ids' | 'groupB_ids'>
): void {
  if (
    new Set(config.groupA_ids).size !== config.groupA_ids.length ||
    new Set(config.groupB_ids).size !== config.groupB_ids.length
  ) {
    throw new Error('Duplicate case IDs in groupA or groupB')
  }
  const groupA = new Set(config.groupA_ids)
  const overlap = config.groupB_ids.filter((id) => groupA.has(id))
  if (overlap.length > 0) {
    throw new Error(`Groups overlap: case IDs ${overlap.join(', ')} appear in both groups`)
  }
}

export async function runAssociationInProcess(
  config: AssociationConfig,
  readGenes: (config: AssociationConfig) => AsyncIterable<AssociationBatch>,
  options: InProcessAssociationOptions = {}
): Promise<AssociationResults> {
  const startedAt = Date.now()
  assertDisjointGroups(config)

  const cancelled = (): boolean => options.signal?.aborted === true
  const slice = createTimeSlice(options.sliceMs ?? DEFAULT_SLICE_MS)
  const progressIntervalMs = options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS
  let lastProgressAt = performance.now()
  const raw: GeneAssociationResult[] = []
  let info: AssociationRunInfo = {
    total_genes: 0,
    samples: [],
    notes: { non_autosomal_variants: 0 }
  }
  for await (const batch of readAhead(readGenes(config), cancelled)) {
    info = batch.info
    for (const gene of batch.genes) {
      if (cancelled()) break
      raw.push(testGene(gene, info.samples, config.weight_scheme))
      const last = raw.length === info.total_genes
      if (!last && !slice.due()) continue
      if (last || performance.now() - lastProgressAt >= progressIntervalMs) {
        options.onProgress?.({ completed: raw.length, total: info.total_genes })
        lastProgressAt = performance.now()
      }
      await slice.yield()
    }
    if (cancelled()) break
  }

  const { total_genes, notes } = info
  if (total_genes === 0) {
    return emptyAssociationResults(config, 'No genes with qualifying variants', startedAt, notes)
  }
  if (cancelled()) return emptyAssociationResults(config, 'Analysis cancelled', startedAt, notes)
  return finalizeAssociationResults(raw, config, startedAt, notes)
}

/** One degenerate gene must not fail the run: it is reported as failed, as in the desktop pool. */
function testGene(
  gene: PackedGene,
  samples: RunSample[],
  weightScheme: WeightScheme
): GeneAssociationResult {
  try {
    return computeGeneAssociation(expandGene(gene, samples), weightScheme)
  } catch (error) {
    mainLogger.error(
      `Association tests failed for gene ${gene.gene_symbol}: ${error instanceof Error ? error.message : String(error)}`,
      'statistics'
    )
    return failedGeneAssociation(gene)
  }
}

/**
 * Cancel the caller's own run on a per-user run registry (web). Returns
 * whether a run was running; another user's run is never touched.
 */
export function cancelOwnAssociation(
  runs: { cancel: (userId: number) => boolean },
  userId: number
): boolean {
  return runs.cancel(userId)
}
