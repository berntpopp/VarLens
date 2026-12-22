import { benjaminiHochberg } from './fdr'
import {
  ASSOCIATION_DROPPED_COVARIATE_TEXT,
  ASSOCIATION_GENE_FAILED,
  ASSOCIATION_MISSING_COVARIATE_TEXT,
  ASSOCIATION_UNMATCHED_GENES_TEXT,
  ASSOCIATION_WARNING_TEXT,
  untestedGeneReason
} from '../../shared/config/domain.config'
import type {
  AssociationBuildResult,
  AssociationConfig,
  AssociationResults,
  GeneAssociationResult,
  GeneAssociationResultWithFDR
} from './types'

function primaryP(config: AssociationConfig, r: GeneAssociationResult): number | null {
  return config.primary_test === 'fisher' ? r.fisher.p_value : r.logistic_burden.p_value
}

/** What a build reports about the run besides its genes. */
type BuildNotes = Omit<AssociationBuildResult, 'genes'>

/** Run-level warning for listed genes that match no stored symbol. */
function unmatchedGeneWarnings({ unmatched_genes: genes = [] }: BuildNotes): string[] {
  if (genes.length === 0) return []
  return [`${genes.length} ${ASSOCIATION_UNMATCHED_GENES_TEXT}: ${genes.join(', ')}`]
}

/** Empty result set with one warning (no qualifying genes, or cancelled). */
export function emptyAssociationResults(
  config: AssociationConfig,
  warning: string,
  startedAt: number,
  notes: BuildNotes = { non_autosomal_variants: 0 }
): AssociationResults {
  return {
    results: [],
    primary_test: config.primary_test,
    config,
    warnings: [warning, ...unmatchedGeneWarnings(notes)],
    non_autosomal_variants: notes.non_autosomal_variants,
    elapsed_ms: Date.now() - startedAt
  }
}

/**
 * Warnings about the samples and covariates. Every gene is fitted on the same samples, so they
 * are per run, not per gene; a gene whose tests failed does not carry them.
 */
function covariateWarnings(rawResults: GeneAssociationResult[], covariates: string[]): string[] {
  const fits = rawResults.map((r) => r.logistic_burden)
  const warnings: string[] = []
  const missing = fits.find((fit) => fit.n_missing_covariate !== undefined)?.n_missing_covariate
  if (missing !== undefined) warnings.push(`${missing} ${ASSOCIATION_MISSING_COVARIATE_TEXT}`)
  const dropped = fits.find((fit) => fit.dropped_covariates !== undefined)?.dropped_covariates
  if (dropped !== undefined) {
    const names = dropped.map((index) => covariates[index] ?? `#${index + 1}`).join(', ')
    warnings.push(`Covariate(s) ${names} ${ASSOCIATION_DROPPED_COVARIATE_TEXT}`)
  }
  return warnings
}

/**
 * Shared tail of an association run (desktop engine and web runner): collect the warnings,
 * apply Benjamini-Hochberg FDR on the primary test, and sort by primary p-value (nulls last).
 *
 * The FDR denominator is the number of genes with a primary p-value. A gene without one (no
 * usable site, no fit, or failed tests) has no q-value, does not count, and has a warning.
 */
export function finalizeAssociationResults(
  rawResults: GeneAssociationResult[],
  config: AssociationConfig,
  startedAt: number,
  notes: BuildNotes = { non_autosomal_variants: 0 }
): AssociationResults {
  const warnings = [
    ...unmatchedGeneWarnings(notes),
    ...covariateWarnings(rawResults, config.covariates)
  ]
  for (const result of rawResults) {
    const code = result.logistic_burden.warning
    if (result.n_variants === 0 && code !== ASSOCIATION_GENE_FAILED) {
      // No usable site: the reason, not the logistic code, matches the table and export.
      warnings.push(`${result.gene_symbol}: ${untestedGeneReason(result.sites_excluded)}`)
    } else if (code !== undefined && code !== '') {
      warnings.push(`${result.gene_symbol}: ${ASSOCIATION_WARNING_TEXT[code] ?? code}`)
    }
  }

  const qValues = benjaminiHochberg(rawResults.map((r) => primaryP(config, r)))
  const results: GeneAssociationResultWithFDR[] = rawResults.map((r, i) => ({
    ...r,
    q_value: qValues[i]
  }))

  results.sort((a, b) => {
    const pa = primaryP(config, a)
    const pb = primaryP(config, b)
    if (pa === null) return 1
    if (pb === null) return -1
    return pa - pb
  })

  return {
    results,
    primary_test: config.primary_test,
    config,
    warnings,
    non_autosomal_variants: notes.non_autosomal_variants,
    elapsed_ms: Date.now() - startedAt
  }
}
