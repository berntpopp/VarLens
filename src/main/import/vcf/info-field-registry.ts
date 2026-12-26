/**
 * Configurable INFO field registry
 *
 * Data-driven mapping from VCF INFO field IDs to VarLens variant columns.
 * Extensible for any VCF-based format (SNV, CNV, STR, SV) without code changes.
 */

import type { InfoFieldMapping, InfoFieldResult, AnnotationResult, InfoFieldDef } from './types'
import {
  MISSING_NUMBER,
  readSourceNumber,
  type LostNumber,
  type NumberKind,
  type SourceNumber
} from '../numeric-value'
import { perAltIndex } from './vcf-allele-splitter'

/** Fields that are handled by the annotation parser and should not go to info_json */
const ANNOTATION_INFO_IDS = new Set(['CSQ', 'ANN'])

/** Default registry covering common annotation pipelines */
export const DEFAULT_INFO_FIELD_MAPPINGS: InfoFieldMapping[] = [
  {
    infoIds: ['gnomADe_AF', 'gnomADg_AF', 'gnomAD_AF'],
    column: 'gnomad_af',
    type: 'float',
    csqField: 'gnomADe_AF',
    description: 'gnomAD population allele frequency'
  },
  {
    infoIds: ['CADD_phred', 'dbNSFP_CADD_phred', 'CADD_PHRED'],
    column: 'cadd',
    type: 'float',
    csqField: 'CADD_PHRED',
    description: 'CADD phred-scaled score'
  },
  {
    infoIds: ['CLNSIG', 'CLINVAR_CLNSIG', 'ClinVar_CLNSIG'],
    column: 'clinvar',
    type: 'string',
    csqField: 'ClinVar_CLNSIG',
    description: 'ClinVar clinical significance'
  }
]

/** The Number of a declared list whose length does not fit the row's alleles. */
const UNEVEN = 'uneven'

/**
 * Column name to AnnotationResult field mapping for priority checking.
 * If the annotation parser already populated a column, the registry skips it.
 */
const COLUMN_TO_ANNOTATION_FIELD: Record<string, keyof AnnotationResult> = {
  gnomad_af: 'gnomadAf',
  cadd: 'cadd',
  clinvar: 'clinvar'
}

/**
 * Apply the INFO field registry to a variant's INFO fields.
 *
 * Resolution priority:
 * 1. CSQ/ANN annotation values (already set) — skip if annotation provided a value
 * 2. Standalone INFO fields matched by registry — map to typed column
 * 3. Unmapped INFO fields — store in info_json, with the text of a mapped number that is
 *    ambiguous, unreadable or one of several values
 *
 * @param info - Raw INFO key-value pairs from VcfRawRecord
 * @param registry - Field mapping registry (default: DEFAULT_INFO_FIELD_MAPPINGS)
 * @param annotation - Annotation result (to check for already-populated columns)
 * @param altIdx - 0-based index of this record's ALT in the source line
 * @param alts - ALT alleles of the source line
 * @param infoDefs - INFO definitions of the header; a field without one counts as undeclared
 * @param uneven - Text of the fields whose number of values does not fit the source line
 * @returns Mapped values and unmapped info_json
 */
interface InfoLookupEntry {
  mapping: InfoFieldMapping
  priority: number
}

const registryLookupCache = new WeakMap<InfoFieldMapping[], Map<string, InfoLookupEntry>>()

function getRegistryLookup(registry: InfoFieldMapping[]): Map<string, InfoLookupEntry> {
  let lookup = registryLookupCache.get(registry)
  if (lookup === undefined) {
    lookup = new Map<string, InfoLookupEntry>()
    for (const mapping of registry) {
      for (let priority = 0; priority < mapping.infoIds.length; priority++) {
        const infoId = mapping.infoIds[priority]
        if (!lookup.has(infoId)) {
          lookup.set(infoId, { mapping, priority })
        }
      }
    }
    registryLookupCache.set(registry, lookup)
  }
  return lookup
}

/** Behind every alias of a mapping. */
const UNREADABLE_RANK = 1_000

export function applyInfoFieldRegistry(
  info: Map<string, string>,
  registry: InfoFieldMapping[],
  annotation: AnnotationResult,
  altIdx = 0,
  alts: readonly string[] = [''],
  infoDefs?: ReadonlyMap<string, InfoFieldDef>,
  uneven?: ReadonlyMap<string, string>
): InfoFieldResult {
  /** The best source of each column so far; the lowest rank wins. */
  const chosen = new Map<
    string,
    { value: string | number | null; lost?: LostNumber; rank: number }
  >()
  const unmapped: Record<string, string> = {}

  const infoIdToMapping = getRegistryLookup(registry)

  // Process each INFO field
  for (const [key, splitValue] of info) {
    // Skip annotation fields (CSQ/ANN are handled separately)
    if (ANNOTATION_INFO_IDS.has(key)) continue

    // A value picked by position could be another allele's: keep the text of the file.
    const unevenText = uneven?.get(key)
    const value = unevenText ?? splitValue
    const entry = infoIdToMapping.get(key)
    if (entry === undefined) {
      // Unmapped — goes to info_json
      unmapped[key] = value
      continue
    }

    const { mapping, priority } = entry
    const annotationField = COLUMN_TO_ANNOTATION_FIELD[mapping.column]
    // The annotation parser already provided this column's value: it takes priority.
    if (annotationField && annotation[annotationField] !== null) continue
    if (mapping.type === 'string') {
      if (unevenText !== undefined) unmapped[key] = value
      else if (value !== '.' && value !== '') {
        choose(chosen, mapping.column, { value, rank: priority })
      }
      continue
    }

    const number = unevenText !== undefined ? UNEVEN : infoDefs?.get(key)?.number
    const read = readInfoNumber(value, mapping, number, altIdx, alts)
    if (read.lost !== undefined) unmapped[key] = value
    if (read.value === null && read.lost === undefined) continue
    if (mapping.column === 'gnomad_af' && annotation.gnomadAfLost === 'unclear') {
      unmapped[key] = value
      continue
    }
    // Any readable value beats a lost one, except that an unclear frequency keeps its
    // place: a later source would answer a question the first left open.
    const keepsPlace = kindOf(mapping) === 'frequency' && read.lost === 'unclear'
    const isLast = read.value === null && !keepsPlace
    choose(chosen, mapping.column, { ...read, rank: priority + (isLast ? UNREADABLE_RANK : 0) })
  }

  const mappedValues = new Map<string, string | number | null>()
  const lost = new Map<string, LostNumber>()
  for (const [column, source] of chosen) {
    if (source.value !== null) mappedValues.set(column, source.value)
    else if (source.lost !== undefined) lost.set(column, source.lost)
  }
  const infoJson = Object.keys(unmapped).length > 0 ? unmapped : null

  return { mappedValues, infoJson, lost }
}

/** Missing (`.`/empty) values never get here, and aliases listed first win in any VCF order. */
function choose<T extends { rank: number }>(chosen: Map<string, T>, column: string, next: T): void {
  const previous = chosen.get(column)
  if (previous === undefined || next.rank < previous.rank) chosen.set(column, next)
}

/** One value of a list, or the reason there is none. */
function valueOfAlt(
  value: string,
  number: string | undefined,
  altIdx: number,
  alts: readonly string[]
): string | undefined {
  if (number === UNEVEN) return undefined
  if (number === 'A') return value
  if (number === 'R') return value.split(',', 2)[1] ?? ''
  if (number === '1' && !value.includes(',')) return value
  const parts = value.split(',', alts.length + 1)
  return parts[perAltIndex(parts.length, altIdx, alts)]
}

/**
 * The value of a number field for one ALT; `unclear` when the file does not say
 * which ALT the value belongs to.
 *
 * `Number=A`/`R` fields were reduced to this ALT by the allele splitter, and a
 * single `Number=1` value is declared to describe the whole record, so it applies
 * to every ALT (as `bcftools norm -m-` copies it). Anything else is read per
 * allele, with exactly one value per ALT.
 */
function readInfoNumber(
  value: string,
  mapping: InfoFieldMapping,
  number: string | undefined,
  altIdx: number,
  alts: readonly string[]
): SourceNumber {
  if (value === '.' || value === '') return MISSING_NUMBER
  const own = valueOfAlt(value, number, altIdx, alts)
  if (own === undefined) {
    return /[^.,]/.test(value) ? { value: null, lost: 'unclear' } : MISSING_NUMBER
  }
  const read = readSourceNumber(own, kindOf(mapping))
  return read.value !== null && mapping.type === 'integer'
    ? { ...read, value: Math.trunc(read.value) }
    : read
}

function kindOf(mapping: InfoFieldMapping): NumberKind {
  return mapping.column === 'gnomad_af' ? 'frequency' : 'score'
}

/**
 * Get field-to-column mapping info for the VCF preview UI.
 * Shows which INFO fields map to which VarLens columns (or info_json).
 */
export function getFieldColumnMapping(
  infoDefs: Map<string, InfoFieldDef>,
  registry: InfoFieldMapping[] = DEFAULT_INFO_FIELD_MAPPINGS
): Array<{
  id: string
  type: string
  number: string
  description: string
  mapsToColumn: string | null
}> {
  // Build reverse lookup
  const infoIdToColumn = new Map<string, string>()
  for (const mapping of registry) {
    for (const infoId of mapping.infoIds) {
      infoIdToColumn.set(infoId, mapping.column)
    }
  }

  const result: Array<{
    id: string
    type: string
    number: string
    description: string
    mapsToColumn: string | null
  }> = []

  for (const [id, def] of infoDefs) {
    if (ANNOTATION_INFO_IDS.has(id)) continue

    result.push({
      id,
      type: def.type,
      number: def.number,
      description: def.description,
      mapsToColumn: infoIdToColumn.get(id) ?? null
    })
  }

  return result
}
