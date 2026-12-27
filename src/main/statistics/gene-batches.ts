/**
 * A burden run as a stream of gene batches: from the ordered rows of a database to packed genes
 * (GeneBatcher), and from there to the tests (readAhead). Shared by both backends.
 */
import { packGenes, runSamples, type AssociationVariantRow } from './contingency'
import type { AssociationBatch, AssociationRunInfo, AssociationRunNotes, PackedGene } from './types'

const MAX_GENES_PER_BATCH = 100
/** Up to this many packed bytes wait for their tests. 64 MB hold about five million calls. */
const READ_AHEAD_BYTES = 64 * 1024 * 1024

/** The batch of a run without a qualifying gene. */
export function emptyBatch(notes: AssociationRunNotes): AssociationBatch {
  return { info: { total_genes: 0, samples: [], notes }, genes: [] }
}

/** Collects rows that arrive in gene order; every gene is packed as soon as its last row is read. */
export class GeneBatcher {
  private readonly info: AssociationRunInfo
  private rows: AssociationVariantRow[] = []
  private genes: PackedGene[] = []

  constructor(
    private readonly groupA_ids: number[],
    private readonly groupB_ids: number[],
    private readonly covariateMap: Map<number, number[]>,
    notes: AssociationRunNotes
  ) {
    const samples = runSamples(groupA_ids, groupB_ids, covariateMap)
    this.info = { total_genes: 0, samples, notes }
  }

  /** `total_genes` is the gene count of the run. Returns a batch when this row starts the next one. */
  add(row: AssociationVariantRow, total_genes: number): AssociationBatch | null {
    this.info.total_genes = total_genes
    let full: AssociationBatch | null = null
    if (this.rows.length > 0 && row.gene_symbol !== this.rows[0].gene_symbol) {
      this.packGene()
      // Small runs get small batches, so that every statistics thread has work.
      if (this.genes.length >= Math.min(MAX_GENES_PER_BATCH, total_genes / 32)) full = this.take()
    }
    this.rows.push(row)
    return full
  }

  /** The remaining genes; without genes when the run has none at all. */
  last(): AssociationBatch {
    this.packGene()
    return this.take()
  }

  private packGene(): void {
    const { rows, groupA_ids, groupB_ids, covariateMap } = this
    this.genes.push(...packGenes(rows, groupA_ids, groupB_ids, covariateMap))
    this.rows = []
  }

  private take(): AssociationBatch {
    const genes = this.genes
    this.genes = []
    return { info: this.info, genes }
  }
}

function packedBytes({ genes }: AssociationBatch): number {
  let bytes = 0
  // 8 bytes per frequency and CADD, and about 500 for the objects of a gene.
  for (const gene of genes) bytes += gene.calls.byteLength + gene.variant_mafs.length * 16 + 500
  return bytes
}

/**
 * Read before testing: the source gives its database connection back at its end, and that should
 * not wait for the statistics. Only a run that packs to more than `maxBytes` is tested in between.
 * `stopped` ends the reading early, but never before the first batch, which tells about the run.
 */
export async function* readAhead(
  source: AsyncIterable<AssociationBatch>,
  stopped: () => boolean,
  maxBytes = READ_AHEAD_BYTES
): AsyncGenerator<AssociationBatch> {
  const iterator = source[Symbol.asyncIterator]()
  const queue: AssociationBatch[] = []
  let queuedBytes = 0
  let open = true
  try {
    for (;;) {
      while (open && queuedBytes < maxBytes && !(queue.length > 0 && stopped())) {
        const next = await iterator.next()
        if (next.done === true) {
          open = false
        } else {
          queue.push(next.value)
          queuedBytes += packedBytes(next.value)
        }
      }
      const batch = queue.shift()
      if (batch === undefined) return
      queuedBytes -= packedBytes(batch)
      yield batch
    }
  } finally {
    if (open) await iterator.return?.()
  }
}
