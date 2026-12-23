import { Worker } from 'worker_threads'
import { resolve } from 'path'
import os from 'os'
import { mainLogger } from '../services/MainLogger'
import { failedGeneAssociation } from './gene-tests'
import type {
  AssociationBatch,
  AssociationRunInfo,
  GeneAssociationResult,
  PackedGene,
  StatisticsWorkerData,
  WeightScheme,
  WorkerRequest,
  WorkerResponse
} from './types'

export class WorkerPool {
  private maxThreads: number
  private workerPath: string
  private aborted = false
  private live = new Set<Worker>()

  constructor(maxThreads?: number, workerPath = resolve(__dirname, 'statistics-worker.js')) {
    const cpus = os.cpus().length
    this.maxThreads = maxThreads ?? Math.max(1, cpus - 1)
    this.workerPath = workerPath
  }

  /** Test every gene of `batches`, which has at least one batch. Always ends `batches`. */
  async run(
    batches: AsyncGenerator<AssociationBatch>,
    weightScheme: WeightScheme,
    onProgress?: (completed: number, total: number) => void
  ): Promise<{ info: AssociationRunInfo; results: GeneAssociationResult[] }> {
    this.aborted = false
    try {
      const first = (await batches.next()).value as AssociationBatch
      const total = first.info.total_genes
      const numWorkers = total < 20 ? Math.min(1, total) : Math.min(this.maxThreads, total)
      const done: { index: number; result: GeneAssociationResult }[] = []

      let waiting: AssociationBatch | undefined = first
      let taken = 0
      const take = async (): Promise<{ genes: PackedGene[]; index: number } | undefined> => {
        let batch = waiting
        waiting = undefined
        batch ??= (await batches.next()).value as AssociationBatch | undefined
        if (batch === undefined) return undefined
        const index = taken
        taken += batch.genes.length
        return { genes: batch.genes, index }
      }

      const workerData = { samples: first.info.samples, weight_scheme: weightScheme }
      await Promise.all(
        Array.from({ length: numWorkers }, () =>
          this.runWorker(workerData, take, (result, index) => {
            done.push({ index, result })
            onProgress?.(done.length, total)
          })
        )
      )
      // Genes with equal p-values keep this order in the final table: worker by worker, as if the
      // genes had been dealt out in turn. Which worker is free first must not decide it.
      done.sort((a, b) => (a.index % numWorkers) - (b.index % numWorkers) || a.index - b.index)
      return { info: first.info, results: done.map(({ result }) => result) }
    } finally {
      // One failed worker ends the run: the others must not go on without a receiver.
      for (const worker of this.live) void worker.terminate()
      await batches.return(undefined)
    }
  }

  /** One thread that tests batches until `take` has no more, or the run is aborted. */
  private async runWorker(
    workerData: StatisticsWorkerData,
    take: () => Promise<{ genes: PackedGene[]; index: number } | undefined>,
    onResult: (result: GeneAssociationResult, index: number) => void
  ): Promise<void> {
    if (this.aborted) return
    const worker = new Worker(this.workerPath, { workerData })
    this.live.add(worker)
    const stopped = new Promise<never>((_resolve, reject) => {
      worker.on('error', reject)
      // A crash must not pass for a finished batch; terminate() on abort exits non-zero too.
      worker.on('exit', (code) => reject(new Error(`Statistics worker exited with code ${code}`)))
    })
    stopped.catch(() => undefined)

    try {
      for (;;) {
        const batch = await Promise.race([take(), stopped])
        if (batch === undefined || this.aborted) return
        await Promise.race([this.testBatch(worker, batch, onResult), stopped])
      }
    } catch (error) {
      if (!this.aborted) throw error
    } finally {
      this.live.delete(worker)
      await worker.terminate()
    }
  }

  private testBatch(
    worker: Worker,
    { genes, index }: { genes: PackedGene[]; index: number },
    onResult: (result: GeneAssociationResult, index: number) => void
  ): Promise<void> {
    return new Promise((resolveBatch) => {
      // Results come in the order of the genes, one per gene.
      let tested = 0
      const onMessage = (msg: WorkerResponse): void => {
        if (this.aborted) return
        if (msg.type === 'error') {
          mainLogger.error(`Worker error for gene ${msg.gene_symbol}: ${msg.error}`, 'statistics')
        }
        onResult(msg.result ?? failedGeneAssociation(genes[tested]), index + tested)
        tested++
        if (tested === genes.length) {
          worker.off('message', onMessage)
          resolveBatch()
        }
      }
      worker.on('message', onMessage)
      worker.postMessage({ type: 'run', genes } satisfies WorkerRequest)
    })
  }

  abort(): void {
    this.aborted = true
    for (const worker of this.live) void worker.terminate()
  }
}
