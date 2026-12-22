import { VEP_CSQ_VALUE_ESCAPES } from '../../../shared/config/vep.config'
import {
  MISSING_NUMBER,
  parseFiniteFloat,
  readSourceNumber,
  type LostNumber
} from '../numeric-value'

export { parseFiniteFloat }

const CSQ_ESCAPE_PATTERN = /%(?:3B|3D|2C|7C|20|25)/gi

/** Undo VEP's CSQ escapes after splitting on `,` and `|`; unknown `%xx` and `&` stay as written. */
export function decodeCsqValue(value: string): string {
  if (!value.includes('%')) return value
  return value.replace(CSQ_ESCAPE_PATTERN, (escape) => VEP_CSQ_VALUE_ESCAPES[escape.toUpperCase()])
}

export interface CsqFieldIndices {
  allele: number
  alleleNum: number
  feature: number
  symbol: number
  consequence: number
  impact: number
  hgvsc: number
  hgvsp: number
  maneSelect: number
  canonical: number
  biotype: number
}

export function buildCsqFieldIndices(csqFieldNames: string[]): CsqFieldIndices {
  return {
    allele: csqFieldNames.indexOf('Allele'),
    alleleNum: csqFieldNames.indexOf('ALLELE_NUM'),
    feature: csqFieldNames.indexOf('Feature'),
    symbol: csqFieldNames.indexOf('SYMBOL'),
    consequence: csqFieldNames.indexOf('Consequence'),
    impact: csqFieldNames.indexOf('IMPACT'),
    hgvsc: csqFieldNames.indexOf('HGVSc'),
    hgvsp: csqFieldNames.indexOf('HGVSp'),
    maneSelect: csqFieldNames.indexOf('MANE_SELECT'),
    canonical: csqFieldNames.indexOf('CANONICAL'),
    biotype: csqFieldNames.indexOf('BIOTYPE')
  }
}

export function getCsqField(parts: string[], idx: number): string | null {
  if (idx < 0 || idx >= parts.length) return null
  const val = parts[idx]
  if (val === '' || val === '.') return null
  return decodeCsqValue(val)
}

export function parseCsqEntry(parts: string[], csqFieldNames: string[]): Map<string, string> {
  const fields = new Map<string, string>()
  for (let i = 0; i < csqFieldNames.length && i < parts.length; i++) {
    const val = parts[i]
    if (val !== '' && val !== '.') {
      fields.set(csqFieldNames[i], decodeCsqValue(val))
    }
  }
  return fields
}

export function extractFromCsq(source: { fields?: Map<string, string> } | null | undefined): {
  gnomadAf: number | null
  gnomadAfLost?: LostNumber
  cadd: number | null
  caddLost?: LostNumber
  clinvar: string | null
  vepClinSig: string | null
} {
  const getField = (key: string): string | null => {
    const raw = source?.fields?.get(key)?.trim()
    return raw === undefined || raw === '' || raw === '.' ? null : raw
  }

  // Exome before genome before the older combined field: the first readable one
  // decides. One whose values disagree counts as such, so the frequency is empty:
  // another source's clear value would look like the answer.
  const frequencies = ['gnomADe_AF', 'gnomADg_AF', 'gnomAD_AF'].map((name) =>
    readSourceNumber(getField(name), 'frequency')
  )
  const gnomadAf =
    frequencies.find(({ value, lost }) => value !== null || lost === 'unclear') ??
    frequencies.find(({ lost }) => lost !== undefined) ??
    MISSING_NUMBER
  const cadd = readSourceNumber(getField('CADD_PHRED'), 'score')
  const clinvar = getField('ClinVar_CLNSIG')
  const vepClinSig = getField('CLIN_SIG')

  return {
    gnomadAf: gnomadAf.value,
    gnomadAfLost: gnomadAf.lost,
    cadd: cadd.value,
    caddLost: cadd.lost,
    clinvar,
    vepClinSig
  }
}
