/**
 * VCF allele splitter
 *
 * Decomposes multi-allelic VCF records into biallelic records,
 * respecting VCF Number semantics for INFO and FORMAT fields.
 */

import type { VcfRawRecord, InfoFieldDef, FormatFieldDef } from './types'
import {
  MAX_VCF_ALT_ALLELES,
  splitBounded,
  splitGenotypeAlleles,
  VcfResourceLimitError,
  withoutLeadingPhase
} from './vcf-resource-limits'

function splitAlleleValues(value: string): string[] {
  const parts = splitBounded(value, ',', MAX_VCF_ALT_ALLELES + 1)
  if (parts === null) {
    throw new VcfResourceLimitError(
      `Allele-valued field has more than ${MAX_VCF_ALT_ALLELES + 1} values`
    )
  }
  return parts
}

/**
 * The Number that AD is read with. Older GATK headers declare it as `.`; with
 * one value per allele (REF + every ALT) it is `R`. No declaration: `R`.
 */
export function effectiveAdNumber(
  declared: string | undefined,
  value: string | undefined,
  altCount: number
): string {
  if (declared === undefined) return 'R'
  const perAllele =
    declared === '.' &&
    value !== undefined &&
    splitBounded(value, ',', MAX_VCF_ALT_ALLELES + 1)?.length === altCount + 1
  return perAllele ? 'R' : declared
}

/**
 * Whether an ALT names an allele of its own. `*`: the allele is missing here because
 * of an upstream deletion, which has its own record; `<*>`/`<NON_REF>`: gVCF blocks.
 */
export function isVariantAllele(alt: string): boolean {
  return alt !== '.' && alt !== '*' && alt !== '<*>' && alt.toUpperCase() !== '<NON_REF>'
}

/**
 * Where the value of ALT `altIdx` is in a list with one value per ALT; -1 when the
 * list does not fit. Not every tool counts `*` or a gVCF's `<NON_REF>`: they have no
 * frequency.
 */
export function perAltIndex(count: number, altIdx: number, alts: readonly string[]): number {
  if (count === alts.length) return altIdx
  const own = alts.filter(isVariantAllele).length
  return count === own ? alts.slice(0, altIdx + 1).filter(isVariantAllele).length - 1 : -1
}

const alleleFieldsOf = new WeakMap<ReadonlyMap<string, InfoFieldDef>, InfoFieldDef[]>()

/**
 * The INFO fields of a row that declare one value per ALT (`Number=A`) or per
 * allele (`Number=R`) and hold another number of values: name → the text of the
 * file. Which value belongs to which ALT is then unknown.
 */
export function unevenInfoFields(
  record: VcfRawRecord,
  infoDefs: ReadonlyMap<string, InfoFieldDef>
): ReadonlyMap<string, string> | undefined {
  let fields = alleleFieldsOf.get(infoDefs)
  if (fields === undefined) {
    fields = [...infoDefs.values()].filter(({ number }) => number === 'A' || number === 'R')
    alleleFieldsOf.set(infoDefs, fields)
  }
  let uneven: Map<string, string> | undefined
  for (const { id, number } of fields) {
    const text = record.info.get(id)
    // Nothing but missing values: nothing is lost.
    if (text === undefined || !/[^.,]/.test(text)) continue
    const values = text.split(',').length
    const fits =
      number === 'R' ? values === record.alt.length + 1 : perAltIndex(values, 0, record.alt) >= 0
    if (!fits) (uneven ??= new Map()).set(id, text)
  }
  return uneven
}

function normalizeVectorToken(value: string | undefined): string {
  return value === undefined || value === '' ? '.' : value
}

/**
 * Split a multi-allelic VcfRawRecord into one record per ALT allele.
 * Single-allelic records are also normalized so Number=A/R FORMAT vectors
 * have the same biallelic representation as split multi-allelic records.
 *
 * @param record - Raw VCF record (may have multiple ALT alleles)
 * @param infoDefs - INFO field definitions from VCF header (for Number semantics)
 * @param formatDefs - FORMAT field definitions from VCF header (for Number semantics)
 * @returns Array of biallelic records (one per ALT allele)
 */
export function splitMultiAllelic(
  record: VcfRawRecord,
  infoDefs: Map<string, InfoFieldDef>,
  formatDefs: Map<string, FormatFieldDef>
): VcfRawRecord[] {
  const results: VcfRawRecord[] = []

  for (let altIdx = 0; altIdx < record.alt.length; altIdx++) {
    const splitRecord: VcfRawRecord = {
      chrom: record.chrom,
      pos: record.pos,
      id: record.id,
      ref: record.ref,
      alt: [record.alt[altIdx]],
      qual: record.qual,
      filter: record.filter,
      info: splitInfoFields(record.info, infoDefs, altIdx, record.alt),
      format: record.format,
      samples: splitSampleFields(record, formatDefs, altIdx)
    }
    results.push(splitRecord)
  }

  return results
}

/**
 * Build one biallelic view for one selected sample. Import mapping uses this
 * instead of materializing every ALT × every sample clone up front.
 */
export function splitAlleleForSample(
  record: VcfRawRecord,
  infoDefs: Map<string, InfoFieldDef>,
  formatDefs: Map<string, FormatFieldDef>,
  altIdx: number,
  sampleName: string
): VcfRawRecord {
  if (!Number.isSafeInteger(altIdx) || altIdx < 0 || altIdx >= record.alt.length) {
    throw new RangeError(`ALT index ${altIdx} is outside the VCF record`)
  }
  const sampleValues = record.samples.get(sampleName)
  const samples = new Map<string, string[]>()
  if (sampleValues !== undefined) {
    samples.set(
      sampleName,
      splitOneSampleFields(record.format, sampleValues, formatDefs, altIdx, record.alt.length)
    )
  }
  const singleAllelic = record.alt.length === 1 && altIdx === 0
  return {
    chrom: record.chrom,
    pos: record.pos,
    id: record.id,
    ref: record.ref,
    alt: singleAllelic ? record.alt : [record.alt[altIdx]],
    qual: record.qual,
    filter: record.filter,
    info: singleAllelic
      ? splitSingleAlleleInfoFast(record.info, infoDefs)
      : splitInfoFields(record.info, infoDefs, altIdx, record.alt),
    format: record.format,
    samples
  }
}

/**
 * Single-allelic INFO fast path (F-25): avoids allocating and copying the full
 * INFO Map on ~95% of VCF rows when no Number=A or Number=R key needs rewriting.
 */
function splitSingleAlleleInfoFast(
  info: Map<string, string>,
  infoDefs: Map<string, InfoFieldDef>
): Map<string, string> {
  for (const [key, value] of info) {
    const number = infoDefs.get(key)?.number
    if (number === 'A') {
      if (value === '' || value.includes(',')) {
        return splitInfoFields(info, infoDefs, 0, [''])
      }
    } else if (number === 'R') {
      const comma = value.indexOf(',')
      if (comma <= 0 || comma === value.length - 1 || value.indexOf(',', comma + 1) !== -1) {
        return splitInfoFields(info, infoDefs, 0, [''])
      }
    }
  }
  return info
}

/**
 * Split INFO fields according to their Number attribute.
 */
function splitInfoFields(
  info: Map<string, string>,
  infoDefs: Map<string, InfoFieldDef>,
  altIdx: number,
  alts: readonly string[]
): Map<string, string> {
  const result = new Map<string, string>()

  for (const [key, value] of info) {
    const def = infoDefs.get(key)
    const number = def?.number ?? '.'

    switch (number) {
      case '0': // Flag — copy to all
      case '1': // Single value — copy to all
        result.set(key, value)
        break

      case 'A': {
        // Per-ALT allele — select value at altIdx
        const parts = splitAlleleValues(value)
        const index = perAltIndex(parts.length, altIdx, alts)
        result.set(key, normalizeVectorToken(parts[index >= 0 ? index : altIdx]))
        break
      }

      case 'R': {
        // Per-allele (REF + ALTs) — keep REF (index 0) + current ALT
        const parts = splitAlleleValues(value)
        if (parts.length > altIdx + 1) {
          result.set(
            key,
            `${normalizeVectorToken(parts[0])},${normalizeVectorToken(parts[altIdx + 1])}`
          )
        } else {
          result.set(key, `${normalizeVectorToken(parts[0])},.`)
        }
        break
      }

      case 'G':
        // Per-genotype — complex, just copy as-is for now
        result.set(key, value)
        break

      default:
        // "." or unknown — copy as-is (CSQ/ANN handled by annotation parser)
        result.set(key, value)
        break
    }
  }

  return result
}

/**
 * Split per-sample FORMAT fields, remapping GT and splitting Number=R fields.
 */
function splitSampleFields(
  record: VcfRawRecord,
  formatDefs: Map<string, FormatFieldDef>,
  altIdx: number
): Map<string, string[]> {
  const result = new Map<string, string[]>()

  for (const [sampleName, values] of record.samples) {
    result.set(
      sampleName,
      splitOneSampleFields(record.format, values, formatDefs, altIdx, record.alt.length)
    )
  }

  return result
}

function splitOneSampleFields(
  format: string[],
  values: string[],
  formatDefs: Map<string, FormatFieldDef>,
  altIdx: number,
  altCount: number
): string[] {
  const newValues = [...values]
  const originalAltAllele = altIdx + 1

  for (let fIdx = 0; fIdx < format.length; fIdx++) {
    const field = format[fIdx]
    if (fIdx >= values.length) break

    if (field === 'GT') {
      newValues[fIdx] = remapGenotype(values[fIdx], originalAltAllele)
      continue
    }

    const declared = formatDefs.get(field)?.number
    const number =
      field === 'AD' ? effectiveAdNumber(declared, values[fIdx], altCount) : (declared ?? '.')
    if (number === 'R') {
      const parts = splitAlleleValues(values[fIdx])
      if (parts.length > altIdx + 1) {
        newValues[fIdx] =
          `${normalizeVectorToken(parts[0])},${normalizeVectorToken(parts[altIdx + 1])}`
      } else {
        newValues[fIdx] = `${normalizeVectorToken(parts[0])},.`
      }
    } else if (number === 'A') {
      const parts = splitAlleleValues(values[fIdx])
      const selected = normalizeVectorToken(parts[altIdx])
      newValues[fIdx] = field === 'AD' ? `.,${selected}` : selected
    }
  }

  return newValues
}

/**
 * Remap a GT string for a specific ALT allele.
 * - The target allele (originalAltAllele) becomes 1
 * - REF (0) stays 0
 * - All other alleles become "." (missing): `1/2` is `1/.` on the first ALT's
 *   row, which every consumer reads as heterozygous (src/shared/utils/genotype.ts)
 *
 * @param sourceGt - Original GT string (e.g. "0/2", "1/2")
 * @param originalAltAllele - 1-based allele number to keep (e.g. 2 for second ALT)
 * @returns Remapped GT string (e.g. "0/1", "1/.")
 */
function remapGenotype(sourceGt: string, originalAltAllele: number): string {
  const gt = withoutLeadingPhase(sourceGt)
  // Determine separator
  const separator = gt.includes('|') ? '|' : '/'
  const alleles = splitGenotypeAlleles(gt)
  if (alleles === null) throw new VcfResourceLimitError('Genotype ploidy exceeds 64 alleles')

  const remapped = alleles.map((a) => {
    if (a === '.') return '.'
    const num = parseInt(a, 10)
    if (isNaN(num)) return '.'
    if (num === 0) return '0'
    if (num === originalAltAllele) return '1'
    return '.'
  })

  return remapped.join(separator)
}
