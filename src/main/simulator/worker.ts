/**
 * Background worker thread for parallel sample generation.
 */
import { parentPort, workerData } from 'node:worker_threads'
import { GeneCatalog } from './catalog'
import { deriveSeed } from './random'
import { createCohortSharedPool } from './generator'
import { generateSample } from './sample'
import type { GeneratedSampleResult, SimulatorOptions } from './types'

export interface WorkerPayload {
  startIdx: number
  endIdx: number
  masterSeed: number
  options: SimulatorOptions
}

export interface WorkerMessage {
  type: 'progress' | 'sample-complete' | 'done' | 'error'
  sampleIndex?: number
  result?: GeneratedSampleResult
  error?: string
}

async function runWorker(): Promise<void> {
  if (!parentPort) return

  try {
    const payload = workerData as WorkerPayload
    const { startIdx, endIdx, masterSeed, options } = payload

    let catalog = GeneCatalog.load()
    if (options.geneFilter && options.geneFilter.length > 0) {
      catalog = catalog.filterGenes(options.geneFilter)
    }

    const poolSeed = deriveSeed(masterSeed, 0, 'shared-pool')
    const sharedPool = createCohortSharedPool(catalog, options, poolSeed)

    for (let idx = startIdx; idx < endIdx; idx++) {
      const result = await generateSample(idx, masterSeed, options, catalog, sharedPool)
      parentPort.postMessage({
        type: 'sample-complete',
        sampleIndex: idx,
        result
      } satisfies WorkerMessage)
    }

    parentPort.postMessage({ type: 'done' } satisfies WorkerMessage)
  } catch (err) {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err)
    parentPort?.postMessage({ type: 'error', error: message } satisfies WorkerMessage)
  }
}

if (parentPort) {
  runWorker().catch((err) => {
    parentPort?.postMessage({ type: 'error', error: String(err) })
  })
}
