import { MAX_CASE_NAME_LENGTH } from '../../../shared/utils/case-name'

/** User-facing copy for case names chosen in the import dialogs. */
export const CASE_NAME_MESSAGES = {
  REQUIRED: 'Case name is required',
  EXISTS: (name: string): string => `A case named '${name}' already exists`,
  REPEATED: 'Each sample needs its own case name',
  TOO_LONG: `Case names have at most ${MAX_CASE_NAME_LENGTH} characters`
} as const

/** Batch review: the samples of a JSON file with several. */
export const BATCH_SAMPLE_COPY = {
  unnamed: '(unnamed sample)',
  selected: (selected: number, all: number): string => `${selected} of ${all} samples selected`,
  caseNameOf: (sample: string): string => `Case name for ${sample}`,
  exists: 'A case with this name exists',
  repeated:
    'Several samples of the file have this name. Give each its own name in the file to import them.'
} as const

/** An import that was cancelled before its end. */
export const CANCELLED_IMPORT_COPY = {
  title: 'The import was cancelled.',
  imported: 'Imported before that',
  notImported: 'Not imported',
  nothing: 'Nothing was imported.',
  tooLate: 'Every file was already processed by then.',
  reason: 'the import was cancelled',
  noCase: 'The import was cancelled. No case was created.'
} as const

/** Variant types a VCF file can be imported as, in menu order. */
export const VARIANT_TYPE_OPTIONS: ReadonlyArray<{ title: string; value: string }> = [
  { title: 'SNV', value: 'snv' },
  { title: 'Indel', value: 'indel' },
  { title: 'SV', value: 'sv' },
  { title: 'CNV', value: 'cnv' },
  { title: 'STR', value: 'str' }
]

/** Estimated variant count above which the VCF review step suggests a BED region filter. */
export const LARGE_VCF_VARIANT_ESTIMATE = 100_000

/** Chip colour of each variant type in the import summary; unknown types are grey. */
export const VARIANT_TYPE_COLORS: Readonly<Record<string, string>> = {
  snv: 'primary',
  indel: 'deep-purple',
  sv: 'orange',
  cnv: 'teal',
  str: 'pink'
}

/** Accessible names of the import controls and progress indicators. */
export const IMPORT_A11Y_COPY = {
  variantType: (fileName: string): string => `Variant type of ${fileName}`,
  overallProgress: 'Import progress',
  fileProgress: (fileName: string): string => `Importing ${fileName}`,
  statusProgress: 'Import status'
} as const
