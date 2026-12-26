import { parentPort, workerData } from 'worker_threads'
import type { StatisticsWorkerData, WorkerRequest, WorkerResponse } from './types'
import { expandGene } from './contingency'
import { computeGeneAssociation } from './gene-tests'

if (!parentPort) throw new Error('Must be run as worker thread')

const { samples, weight_scheme } = workerData as StatisticsWorkerData

// One message per batch of genes; WorkerPool ends the thread after the last one.
parentPort.on('message', (request: WorkerRequest) => {
  if (request.type === 'run') {
    for (const gene of request.genes) {
      try {
        parentPort!.postMessage({
          type: 'result',
          gene_symbol: gene.gene_symbol,
          result: computeGeneAssociation(expandGene(gene, samples), weight_scheme)
        } satisfies WorkerResponse)
      } catch (error) {
        parentPort!.postMessage({
          type: 'error',
          gene_symbol: gene.gene_symbol,
          error: error instanceof Error ? error.message : String(error)
        } satisfies WorkerResponse)
      }
    }
  }
})
