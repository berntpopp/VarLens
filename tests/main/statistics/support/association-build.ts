/** A whole burden run at once, with the per-sample data of every gene: small fixtures only. */
import { AssociationDataBuilder as SqliteBuilder } from '../../../../src/main/database/AssociationDataBuilder'
import {
  expandGene,
  packGenes,
  runSamples,
  type AssociationVariantRow
} from '../../../../src/main/statistics/contingency'
import type {
  AssociationBatch,
  AssociationRunNotes,
  GeneContingencyData
} from '../../../../src/main/statistics/types'
import { PostgresAssociationDataBuilder as PostgresBuilder } from '../../../../src/main/storage/postgres/PostgresAssociationDataBuilder'

export function buildGeneContingencyData(
  rows: AssociationVariantRow[],
  groupA_ids: number[],
  groupB_ids: number[],
  covariateMap: Map<number, number[]>
): GeneContingencyData[] {
  const samples = runSamples(groupA_ids, groupB_ids, covariateMap)
  return packGenes(rows, groupA_ids, groupB_ids, covariateMap).map((g) => expandGene(g, samples))
}

function wholeRun(
  batches: AssociationBatch[]
): AssociationRunNotes & { genes: GeneContingencyData[] } {
  const { samples, notes } = batches[0].info
  return {
    genes: batches.flatMap((batch) => batch.genes.map((gene) => expandGene(gene, samples))),
    ...notes
  }
}

export class AssociationDataBuilder extends SqliteBuilder {
  build(...args: Parameters<SqliteBuilder['batches']>): ReturnType<typeof wholeRun> {
    return wholeRun([...this.batches(...args)])
  }
}

export class PostgresAssociationDataBuilder extends PostgresBuilder {
  async build(
    ...args: Parameters<PostgresBuilder['batches']>
  ): Promise<ReturnType<typeof wholeRun>> {
    const batches: AssociationBatch[] = []
    for await (const batch of this.batches(...args)) batches.push(batch)
    return wholeRun(batches)
  }
}
