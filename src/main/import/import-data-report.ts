/**
 * The data report of one import, gathered from the per-thread collectors
 * (unranked ClinVar values, gnomAD AF range, ambiguous CSQ sites, rows left
 * out). One implementation for the SQLite and the PostgreSQL import worker.
 */
import { IMPORT_MESSAGES } from '../../shared/config/import.config'
import type { ImportDataReport } from '../../shared/types/import'
import { resetAfOutOfRange, takeAfOutOfRange } from './af-out-of-range'
import { resetImportOutcome, takeImportWarnings } from './import-outcome'
import {
  importDataReport,
  resetUnrankedClinvar,
  takeUnrankedClinvar,
  unrankedClinvarLogLine
} from './unranked-clinvar'
import { resetAmbiguousCsqSites, takeAmbiguousCsqSites } from './vcf/vcf-csq-allele'

/** Forget what an earlier import on this thread collected. */
export function resetImportDataReport(): void {
  resetUnrankedClinvar()
  resetAfOutOfRange()
  resetAmbiguousCsqSites()
  resetImportOutcome()
}

/**
 * Take the report of the import that just ended and log it as `[source] name: …`
 * (worker threads have no structured logger: the documented console exception).
 * `variantCount` undefined: the import has no case, so it is not "empty" either.
 */
export function takeImportDataReport(
  source: string,
  name: string,
  variantCount: number | undefined
): ImportDataReport {
  const unrankedClinvar = takeUnrankedClinvar()
  const afOutOfRange = takeAfOutOfRange()
  const csqAmbiguousSites = takeAmbiguousCsqSites()
  const warnings = variantCount === undefined ? undefined : takeImportWarnings(variantCount)
  if (unrankedClinvar !== undefined) {
    console.warn(`[${source}] ${unrankedClinvarLogLine(name, unrankedClinvar)}`)
  }
  const messages = [
    ...(afOutOfRange !== undefined ? [IMPORT_MESSAGES.afOutOfRange(afOutOfRange)] : []),
    ...(csqAmbiguousSites !== undefined
      ? [IMPORT_MESSAGES.csqAmbiguousSites(csqAmbiguousSites)]
      : []),
    ...(warnings ?? [])
  ]
  for (const message of messages) console.warn(`[${source}] ${name}: ${message}`)
  return importDataReport({ unrankedClinvar, afOutOfRange, csqAmbiguousSites, warnings })
}
