/**
 * How a batch import names the case of a file. One implementation for every
 * runtime (desktop SQLite worker path, session/Postgres path, web) and for the
 * renderer's live preview, so the duplicate rule can never drift between them.
 */

/** The longest case name the import accepts. */
export const MAX_CASE_NAME_LENGTH = 255

/** Trailing extensions removed from a file name, outermost first. */
const TRAILING_EXTENSIONS = ['.gz', '.json', '.vcf'] as const

function stripTrailingExtension(name: string, extension: string): string {
  return name.toLowerCase().endsWith(extension) ? name.slice(0, -extension.length) : name
}

function removeStripText(name: string, stripText?: string): string {
  if (stripText === undefined || stripText === '') return name
  return name.split(stripText).join('').trim()
}

/**
 * Case name for a file: the name without `.gz`, `.json` and `.vcf`
 * (case-insensitive) and without the optional user-supplied strip text.
 * `X.vcf.gz`, `X.vcf`, `X.json.gz` and `X.json` all give `X`.
 */
export function deriveCaseName(fileName: string, stripText?: string): string {
  let name = fileName
  for (const extension of TRAILING_EXTENSIONS) name = stripTrailingExtension(name, extension)
  return removeStripText(name, stripText)
}

/** Default case name of one sample of a JSON file with several: the sample's name, as for a VCF. */
export function sampleCaseName(sample: string, stripText?: string): string {
  return removeStripText(sample, stripText).trim()
}

/** How an import names one sample of a file in its progress and summary. */
export function sampleFileLabel(fileName: string, sample: string): string {
  return `${fileName} (${sample.trim() === '' ? 'unnamed sample' : sample})`
}

/**
 * The name versions up to 0.76 gave the same file: `.vcf` was not stripped
 * (and matching was case-sensitive), so `X.vcf.gz` became case `X.vcf`. Only
 * used to recognise those existing cases as duplicates.
 */
export function legacyCaseName(fileName: string, stripText?: string): string {
  let name = fileName
  if (name.endsWith('.gz')) name = name.slice(0, -3)
  if (name.endsWith('.json')) name = name.slice(0, -5)
  return removeStripText(name, stripText)
}

export interface ResolvedCaseName {
  /** The existing case's name when the file is a duplicate, else the derived name. */
  caseName: string
  isDuplicate: boolean
}

/**
 * Decide a file's case name against the existing cases. A case stored under
 * the legacy name is the SAME case as the file: it is reported as the
 * duplicate under its existing name, so "skip" skips it and "overwrite"
 * replaces it in place instead of importing a second copy next to it.
 */
export function resolveCaseName(
  fileName: string,
  stripText: string | undefined,
  exists: (caseName: string) => boolean
): ResolvedCaseName {
  const caseName = deriveCaseName(fileName, stripText)
  if (exists(caseName)) return { caseName, isDuplicate: true }
  const legacy = legacyCaseName(fileName, stripText)
  if (legacy !== caseName && exists(legacy)) return { caseName: legacy, isDuplicate: true }
  return { caseName, isDuplicate: false }
}

/**
 * Name a replacement is imported under until it takes the place of case
 * `oldId`: `cases.name` is UNIQUE and the old case keeps its name until then.
 */
export function replacementCaseName(caseName: string, oldId: number): string {
  return `${caseName} (replacing #${oldId})`
}

/** The case a {@link replacementCaseName} was built for; null for any other name. */
export function parseReplacementCaseName(name: string): { caseName: string; oldId: number } | null {
  const match = /^(.+) \(replacing #(\d+)\)$/s.exec(name)
  return match === null ? null : { caseName: match[1], oldId: Number(match[2]) }
}
