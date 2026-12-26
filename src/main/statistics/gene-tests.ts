import { logisticBurdenTest, noLogisticResult } from './burden'
import { fisherExactTest } from './fisher'
import { ASSOCIATION_GENE_FAILED } from '../../shared/config/domain.config'
import type {
  FisherResult,
  GeneAssociationResult,
  GeneCarrierCounts,
  GeneContingencyData,
  PackedGene,
  WeightScheme
} from './types'

const NOT_TESTED: FisherResult = {
  p_value: null,
  odds_ratio: null,
  odds_ratio_infinite: false,
  ci_lower: null,
  ci_upper: null
}

/**
 * Fisher's exact test + logistic burden test for one gene. Pure; runs in the
 * desktop statistics worker threads and in-process on the web server.
 */
export function computeGeneAssociation(
  gene: GeneContingencyData,
  weightScheme: WeightScheme
): GeneAssociationResult {
  const sitesUsed = gene.samples.length > 0 ? gene.samples[0].dosages.length : 0
  // No usable site is not a test: a Fisher p of 1 would count in the FDR correction.
  const fisher =
    sitesUsed === 0
      ? NOT_TESTED
      : fisherExactTest(
          gene.groupA_carrier_count,
          gene.groupB_carrier_count,
          gene.groupA_non_carrier_count,
          gene.groupB_non_carrier_count
        )
  return {
    ...geneCounts(gene, sitesUsed),
    fisher,
    logistic_burden: logisticBurdenTest(gene.samples, weightScheme)
  }
}

/**
 * Row of a gene whose tests threw. It stays in the results with a warning and without p-values,
 * so it is visible but does not count in the FDR correction.
 */
export function failedGeneAssociation(gene: PackedGene): GeneAssociationResult {
  return {
    ...geneCounts(gene, gene.variant_mafs.length),
    fisher: NOT_TESTED,
    logistic_burden: noLogisticResult(ASSOCIATION_GENE_FAILED)
  }
}

function geneCounts(
  gene: GeneCarrierCounts,
  sitesUsed: number
): Omit<GeneAssociationResult, 'fisher' | 'logistic_burden'> {
  return {
    gene_symbol: gene.gene_symbol,
    n_variants: sitesUsed,
    sites_excluded: gene.sites_excluded,
    groupA_carriers: gene.groupA_carrier_count,
    groupB_carriers: gene.groupB_carrier_count,
    groupA_total: gene.groupA_carrier_count + gene.groupA_non_carrier_count,
    groupB_total: gene.groupB_carrier_count + gene.groupB_non_carrier_count
  }
}
