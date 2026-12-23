/**
 * What became of the rows of an import that are not in the case: skipped as
 * unreadable, removed by the import filters, or without an ALT allele for the
 * selected sample. Counted per worker thread, like the gnomAD AF range check
 * (./af-out-of-range.ts), and turned into the warnings of the import result,
 * so that a file that yields nothing never looks like a plain success.
 */
import { ImportFileError } from '../ipc/errors'
import { IMPORT_MESSAGES } from '../../shared/config/import.config'
import type { LostNumber } from './numeric-value'
import type { VcfMappedVariant } from './vcf/types'

/** Distinct skip reasons a warning names, and how much of each. */
const MAX_REASONS = 3
const MAX_REASON_CHARS = 200

let rowsRead = 0
let rowsFiltered = 0
let rowsSkipped = 0
const reasons = new Set<string>()
let importedSample = ''
const otherSamples = new Set<string>()
let referenceMismatches = 0
let unclearNumbers = 0
let unreadableNumbers = 0
/** INFO fields whose values did not fit the alleles: how often, and where first. */
const unevenFields = new Map<string, { count: number; first: string }>()
/** Warnings of the files of a multi-file import that are done; null outside of one. */
let fileWarnings: string[] | null = null
/** Sample names come from the file: count no more than this. */
const MAX_OTHER_SAMPLES = 10_000

export function resetImportOutcome(): void {
  fileWarnings = null
  resetCounts()
}

function resetCounts(): void {
  rowsRead = 0
  rowsFiltered = 0
  rowsSkipped = 0
  reasons.clear()
  otherSamples.clear()
  referenceMismatches = 0
  unclearNumbers = 0
  unreadableNumbers = 0
  unevenFields.clear()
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

/** The file holds `other` besides the one sample this import reads, unasked. */
export function noteOtherSample(imported: string, other: string): void {
  importedSample = imported
  if (otherSamples.size < MAX_OTHER_SAMPLES) otherSamples.add(other)
}

/** An indel's REF is not what the configured reference FASTA holds at its position. */
export function noteReferenceMismatch(): void {
  referenceMismatches += 1
}

/** A gnomAD, CADD, QUAL or HPO column was left empty although the file has text for it. */
export function noteLostNumber(lost: LostNumber | undefined): void {
  if (lost === 'unclear') unclearNumbers += 1
  else if (lost === 'unreadable') unreadableNumbers += 1
}

/** What a stored VCF variant lost of its row. */
export function noteImportedVariant(
  variant: Pick<VcfMappedVariant, 'chr' | 'pos' | '_lostNumbers' | '_unevenFields'>
): void {
  variant._lostNumbers?.forEach(noteLostNumber)
  for (const field of variant._unevenFields ?? []) {
    const noted = unevenFields.get(field)
    if (noted !== undefined) noted.count += 1
    else unevenFields.set(field, { count: 1, first: `${variant.chr}:${variant.pos}` })
  }
}

/** Note the samples of a VCF that was imported without choosing one: its first is read. */
export function noteOtherVcfSamples(
  imported: string,
  requested: string | undefined,
  samples: readonly string[]
): void {
  if (requested !== undefined && requested !== '') return
  for (const sample of samples) if (sample !== imported) noteOtherSample(imported, sample)
}

/**
 * A file of a multi-file import ended: keep its warnings under its name (if given), or drop
 * them when it failed (`variantCount` null), and count afresh for the next file.
 */
export function endImportFile(fileName: string, variantCount: number | null): void {
  fileWarnings ??= []
  if (variantCount !== null) {
    fileWarnings.push(
      ...currentWarnings(variantCount).map((text) =>
        fileName === '' ? text : `${fileName}: ${text}`
      )
    )
  }
  resetCounts()
}

/** The warnings of the import since the last call (undefined when none), and start over. */
export function takeImportWarnings(variantCount: number): string[] | undefined {
  const warnings = fileWarnings ?? currentWarnings(variantCount)
  resetImportOutcome()
  return warnings.length > 0 ? warnings : undefined
}

function currentWarnings(variantCount: number): string[] {
  const outcome = {
    read: Math.max(rowsRead, rowsSkipped),
    filtered: rowsFiltered,
    skipped: rowsSkipped,
    reasons: [...reasons].slice(0, MAX_REASONS),
    moreReasons: reasons.size > MAX_REASONS
  }
  const warnings: string[] = []
  if (variantCount === 0) warnings.push(IMPORT_MESSAGES.noVariants(outcome))
  else if (outcome.skipped > 0) warnings.push(IMPORT_MESSAGES.rowsSkipped(outcome))
  if (otherSamples.size > 0) {
    warnings.push(IMPORT_MESSAGES.otherSamples(importedSample, otherSamples.size))
  }
  if (referenceMismatches > 0) {
    warnings.push(IMPORT_MESSAGES.referenceMismatch(referenceMismatches))
  }
  for (const [field, { count, first }] of unevenFields) {
    warnings.push(IMPORT_MESSAGES.unevenField(field, count, first))
  }
  if (unclearNumbers > 0) warnings.push(IMPORT_MESSAGES.unclearNumbers(unclearNumbers))
  if (unreadableNumbers > 0) warnings.push(IMPORT_MESSAGES.unreadableNumbers(unreadableNumbers))
  return warnings
}

/** Why an import that yielded no variants must not replace an existing case. */
export function emptyReplacementError(
  caseName: string,
  warnings: readonly string[] | undefined
): Error {
  return new ImportFileError(
    [IMPORT_MESSAGES.emptyReplacement(caseName), ...(warnings ?? [])].join(' ').trim()
  )
}
