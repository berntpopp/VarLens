/**
 * What became of the rows of an import that are not in the case: skipped as
 * unreadable, removed by the import filters, or without an ALT allele for the
 * selected sample. Counted per worker thread, like the gnomAD AF range check
 * (./af-out-of-range.ts), and turned into the warnings of the import result,
 * so that a file that yields nothing never looks like a plain success.
 */
import { IMPORT_MESSAGES } from '../../shared/config/import.config'

/** Distinct skip reasons a warning names, and how much of each. */
const MAX_REASONS = 3
const MAX_REASON_CHARS = 200

let rowsRead = 0
let rowsFiltered = 0
let rowsSkipped = 0
const reasons = new Set<string>()

export function resetImportOutcome(): void {
  rowsRead = 0
  rowsFiltered = 0
  rowsSkipped = 0
  reasons.clear()
}

/** A data row of a VCF was read (whatever becomes of it). */
export function noteRowRead(): void {
  rowsRead++
}

/** The import filters removed every variant of a row. */
export function noteRowFiltered(): void {
  rowsFiltered++
}

/** A row (or JSON record) was skipped as unreadable. */
export function noteRowSkipped(reason: string): void {
  rowsSkipped++
  if (reasons.size <= MAX_REASONS) reasons.add(reason.slice(0, MAX_REASON_CHARS))
}

/** The warnings of the import since the last call (undefined when none), and start over. */
export function takeImportWarnings(variantCount: number): string[] | undefined {
  const outcome = {
    read: Math.max(rowsRead, rowsSkipped),
    filtered: rowsFiltered,
    skipped: rowsSkipped,
    reasons: [...reasons].slice(0, MAX_REASONS),
    moreReasons: reasons.size > MAX_REASONS
  }
  resetImportOutcome()
  if (variantCount === 0) return [IMPORT_MESSAGES.noVariants(outcome)]
  if (outcome.skipped > 0) return [IMPORT_MESSAGES.rowsSkipped(outcome)]
  return undefined
}

/** Why an import that yielded no variants must not replace an existing case. */
export function emptyReplacementError(
  caseName: string,
  warnings: readonly string[] | undefined
): Error {
  return new Error(
    [IMPORT_MESSAGES.emptyReplacement(caseName), ...(warnings ?? [])].join(' ').trim()
  )
}
