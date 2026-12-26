import { IMPORTABLE_VARIANT_EXTENSIONS, type IgnoredFiles } from '../utils/importable-file'

/** Valid range of an allele frequency; imports warn about (but keep) values outside it. */
export const ALLELE_FREQUENCY_RANGE = { min: 0, max: 1 } as const

/**
 * What the sample list of one JSON file may hold (src/main/import/json-samples.ts), and
 * how long a web request may read files for their lists: well below a proxy's time limit.
 */
export const JSON_SAMPLE_LIMITS = {
  count: 5_000,
  nameBytes: 16 * 1024,
  webScanMs: 20_000
} as const

/** Rows of an import that are not in the case (src/main/import/import-outcome.ts). */
export interface ImportRowOutcome {
  read: number
  filtered: number
  skipped: number
  /** Representative skip reasons. */
  reasons: readonly string[]
  moreReasons: boolean
}

const rows = (count: number): string =>
  `${count.toLocaleString('en-US')} row${count === 1 ? '' : 's'}`

const skipReasons = ({ reasons, moreReasons }: ImportRowOutcome): string =>
  reasons.length === 0 ? '' : ` (${reasons.join('; ')}${moreReasons ? '; ...' : ''})`

/** So many cases are named in a message. */
const MAX_NAMES = 5

/** User-facing import messages, shared by the desktop and web import paths. */
export const IMPORT_MESSAGES = {
  /** A columnar row whose width differs from the header would shift every later value. */
  rowWidthMismatch: (row: number, values: number, columns: number): string =>
    `Row ${row} has ${values} values but the header declares ${columns} columns`,
  /** A columnar row that is no array has no columns at all. */
  rowNotAList: (row: number): string => `Row ${row} is not a list of values`,
  /** gnomAD AF values outside [0, 1]: likely a percentage or a wrong column. */
  afOutOfRange: (count: number): string =>
    `${count.toLocaleString('en-US')} variant${count === 1 ? ' has' : 's have'} a gnomAD AF ` +
    `outside ${ALLELE_FREQUENCY_RANGE.min}–${ALLELE_FREQUENCY_RANGE.max} (a percentage or the ` +
    `wrong column?), stored as imported: allele-frequency filters may hide ` +
    `${count === 1 ? 'it' : 'them'}.`,
  /** VEP ran with --minimal and without --allele_number: some alleles share a CSQ spelling. */
  csqAmbiguousSites: (count: number): string =>
    `${count.toLocaleString('en-US')} multi-allelic site${count === 1 ? '' : 's'} could not ` +
    `match VEP annotations to an allele (VEP --minimal without ALLELE_NUM): gene, consequence ` +
    `and HGVS were left empty there. Re-run VEP with --allele_number.`,
  /** Rows that could not be read; the rest of the file is imported. */
  rowsSkipped: (outcome: ImportRowOutcome): string =>
    `${rows(outcome.skipped)} skipped, not imported${skipReasons(outcome)}.`,
  /** The import ended without a single variant, and why. */
  noVariants: (outcome: ImportRowOutcome): string => {
    const { read, filtered, skipped } = outcome
    if (read === 0) return 'No variants were imported: the file contains no variant rows.'
    const withoutAllele = read - filtered - skipped
    const parts = [
      ...(skipped > 0 ? [`${rows(skipped)} skipped${skipReasons(outcome)}`] : []),
      ...(filtered > 0 ? [`${rows(filtered)} removed by the import filters`] : []),
      ...(withoutAllele > 0
        ? [`${rows(withoutAllele)} without an ALT allele for the selected sample`]
        : [])
    ]
    return `No variants were imported: ${parts.join(', ')}.`
  },
  /** A file with several samples was imported without choosing one. */
  otherSamples: (imported: string, others: number): string =>
    `The file holds ${(others + 1).toLocaleString('en-US')} samples; only "${imported}" was ` +
    `imported.`,
  /** Two samples of one name: their variants cannot be told apart, and are never merged. */
  repeatedSample: (name: string): string =>
    `The file names sample "${name}" more than once, so its variants could be those of two ` +
    `people. Give each sample its own name in the file.`,
  sampleNotFound: (name: string): string => `The file holds no sample "${name}".`,
  tooManySamples:
    `The file holds more than ${JSON_SAMPLE_LIMITS.count.toLocaleString('en-US')} samples, or a ` +
    `sample name that is too long. Split the file to import them.`,
  /** The check for several samples ended before it had read these files. */
  samplesUnchecked: (alone: boolean): string =>
    'Not checked for several samples, because reading took too long. If a file holds several, ' +
    'only the first is imported, and the summary says so. To choose the samples, ' +
    (alone
      ? 'split the file into one file per sample.'
      : 'import such a file on its own, or split it into one file per sample.'),
  databaseSwitched: 'Another database was opened. Choose the files again to import them there.',
  /** The rest of an import ends with a switch; of the last file or sample nothing is known. */
  stoppedBySwitch: (names: readonly string[]): string => {
    const more = names.length - MAX_NAMES
    return (
      'The import stopped because another database was opened. Check which of these ' +
      `the previous one has: ${names.slice(0, MAX_NAMES).join(', ')}` +
      `${more > 0 ? ` and ${more} more` : ''}.`
    )
  },
  /** Several different frequencies, or one value for several ALT alleles: the column stays empty. */
  unclearNumbers: (count: number): string =>
    `${count.toLocaleString('en-US')} gnomAD or CADD value(s) were left empty because the file ` +
    `does not say which value belongs to the allele. An empty frequency does not mean that the ` +
    `variant is absent from gnomAD: see the variant's additional fields for the original text.`,
  /** A Number=A or Number=R INFO field whose values cannot be told apart by allele. */
  unevenField: (field: string, count: number, first: string): string =>
    `INFO field ${field}: ${count.toLocaleString('en-US')} variant${count === 1 ? ' is' : 's are'} ` +
    `from rows with more or fewer values than alleles, first at ${first}. The file does not say ` +
    `which value belongs to which allele.`,
  /** Text such as `0,01` or `<0.0001` in a number column. */
  unreadableNumbers: (count: number): string =>
    `${count.toLocaleString('en-US')} value(s) of number columns (gnomAD, CADD, quality, HPO ` +
    `score) are not numbers and were left empty. See the variant's additional fields for the ` +
    `original text.`,
  /** VARLENS_REFERENCE_FASTA does not fit the file, most likely another genome build. */
  referenceMismatch: (count: number): string =>
    `${count.toLocaleString('en-US')} indel(s) were not left-aligned: their REF allele differs ` +
    `from the reference FASTA (VARLENS_REFERENCE_FASTA). Is it the same genome build?`,
  /** Files of a ZIP archive that are not variant files. */
  ignoredFiles: ({ count, names }: IgnoredFiles): string =>
    `${count.toLocaleString('en-US')} file${count === 1 ? ' in the archive is' : 's in the archive are'} ` +
    `not importable (${IMPORTABLE_VARIANT_EXTENSIONS.map((ext) => `.${ext}`).join(', ')}) and ` +
    `${count === 1 ? 'was' : 'were'} ignored: ${names.join(', ')}` +
    `${count > names.length ? ` and ${count - names.length} more` : ''}`,
  /** What an overwrite costs: everything stored under the old case's id (ON DELETE CASCADE). */
  overwriteWarning:
    'The existing case is deleted with everything recorded for it: its own ACMG ' +
    'classifications, stars and comments, tags, transcript choices, case details, data notes, ' +
    'HPO terms, metrics, external IDs, case comments, active gene panels, and its membership in ' +
    'cohort groups and families / analysis groups. Global classifications, stars and comments stay with their variants.',
  /** An overwrite whose file yields nothing must not cost the existing case. */
  emptyReplacement: (caseName: string): string =>
    `Case "${caseName}" was not overwritten and is unchanged.`
} as const
