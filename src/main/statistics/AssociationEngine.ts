import type {
  AssociationBatch,
  AssociationConfig,
  AssociationResults,
  GeneAssociationResult,
  AssociationRunInfo
} from './types'
import { AssociationDataBuilder } from '../database/AssociationDataBuilder'
import { emptyAssociationResults, finalizeAssociationResults } from './finalize'
import { receiveBatches } from './batch-port'
import { readAhead } from './gene-batches'
import { WorkerPool } from './WorkerPool'
import type Database from 'better-sqlite3-multiple-ciphers'
import type { DbPool } from '../database/DbPool'

/**
 * Main orchestrator for association analysis.
 * Distributes gene-level statistical tests across worker threads
 * using WorkerPool for parallel computation.
 *
 * When a DbPool is provided, the data-building step (heavy SQL + JS grouping)
 * runs off the main Electron thread via the Piscina worker pool, and the genes
 * come back in batches.
 */
export class AssociationEngine {
  private db: Database.Database | null
  private onProgress?: (completed: number, total: number) => void
  private pool: WorkerPool | null = null
  private dbPool: DbPool | null
  private aborted = false

  constructor(
    /** Only read without a pool. */
    db: Database.Database | null,
    onProgress?: (completed: number, total: number) => void,
    dbPool?: DbPool | null
  ) {
    this.db = db
    this.onProgress = onProgress
    this.dbPool = dbPool ?? null
  }

  async run(config: AssociationConfig): Promise<AssociationResults> {
    const start = Date.now()
    this.aborted = false

    // Per-gene contingency data (off main thread when pool available), tested in parallel
    // across worker threads
    this.pool = new WorkerPool(config.max_threads > 0 ? config.max_threads : undefined)
    let tested: { info: AssociationRunInfo; results: GeneAssociationResult[] }
    try {
      tested = await this.pool.run(
        readAhead(this.readGenes(config), () => this.aborted),
        config.weight_scheme,
        this.onProgress
      )
    } finally {
      this.pool = null
    }
    const { info, results } = tested

    if (info.total_genes === 0) {
      return emptyAssociationResults(config, 'No genes with qualifying variants', start, info.notes)
    }
    if (this.aborted) {
      return emptyAssociationResults(config, 'Analysis cancelled', start, info.notes)
    }

    // Warnings, FDR correction and sorting (shared with the web runner)
    return finalizeAssociationResults(results, config, start, info.notes)
  }

  private async *readGenes(config: AssociationConfig): AsyncGenerator<AssociationBatch> {
    const { groupA_ids, groupB_ids, filters, covariates } = config
    if (this.dbPool !== null) {
      const dbPool = this.dbPool
      yield* receiveBatches((port) =>
        dbPool.run(
          {
            type: 'association:build',
            params: [groupA_ids, groupB_ids, filters, covariates, port]
          },
          [port]
        )
      )
      return
    }
    if (this.db === null) throw new Error('No connection to read the variants from')
    // Read to the end in one go: this is the connection of the main thread, and its writes must
    // not meet the open transaction of the builder.
    yield* [
      ...new AssociationDataBuilder(this.db).batches(groupA_ids, groupB_ids, filters, covariates)
    ]
  }

  abort(): void {
    this.aborted = true
    this.pool?.abort()
  }
}
