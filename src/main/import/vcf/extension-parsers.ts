import { MAX_VCF_ALT_ALLELES, splitBounded } from './vcf-resource-limits'

export interface SvExtensionRow {
  sv_is_precise: number
  cipos_left: number | null
  cipos_right: number | null
  ciend_left: number | null
  ciend_right: number | null
  support: number | null
  coverage: string | null
  strand: string | null
  stdev_len: number | null
  stdev_pos: number | null
  vaf: number | null
  dr: number | null
  dv: number | null
  pe_support: number | null
  sr_support: number | null
  event_id: string | null
  mate_id: string | null
}

export interface CnvExtensionRow {
  copy_number: number | null
  copy_number_quality: number | null
  homozygosity_ref: number | null
  homozygosity_alt: number | null
  sm: number | null
  bin_count: number | null
}

export interface StrExtensionRow {
  repeat_id: string | null
  variant_catalog_id: string | null
  repeat_unit: string | null
  display_repeat_unit: string | null
  ref_copies: number | null
  alt_copies: string | null
  repeat_length: number | null
  str_status: string | null
  normal_max: number | null
  pathologic_min: number | null
  disease: string | null
  inheritance_mode: string | null
  source_display: string | null
  rank_score: string | null
  locus_coverage: number | null
  support_type: string | null
  confidence_interval: string | null
}

function parseStringOrNull(val: string | undefined): string | null {
  if (val === undefined || val === '' || val === '.') return null
  return val
}

function parseIntOrNull(val: string | undefined): number | null {
  if (val === undefined || val === '' || val === '.') return null
  const n = parseInt(val, 10)
  return Number.isNaN(n) ? null : n
}

function parseFloatOrNull(val: string | undefined): number | null {
  if (val === undefined || val === '' || val === '.') return null
  const n = parseFloat(val)
  return Number.isNaN(n) ? null : n
}

function parseCiInterval(val: string | undefined): [number | null, number | null] {
  if (val === undefined || val === '') return [null, null]
  const parts = splitBounded(val, ',', MAX_VCF_ALT_ALLELES + 1)
  if (parts === null) return [null, null]
  if (parts.length !== 2) return [null, null]
  return [parseIntOrNull(parts[0]), parseIntOrNull(parts[1])]
}

export function extractSvFields(
  info: Map<string, string>,
  formatRaw: Map<string, string>
): SvExtensionRow {
  const [ciposL, ciposR] = parseCiInterval(info.get('CIPOS'))
  const [ciendL, ciendR] = parseCiInterval(info.get('CIEND'))

  const prValue = formatRaw.get('PR')
  const srValue = formatRaw.get('SR')
  const prParts =
    prValue === undefined ? undefined : splitBounded(prValue, ',', MAX_VCF_ALT_ALLELES + 1)
  const srParts =
    srValue === undefined ? undefined : splitBounded(srValue, ',', MAX_VCF_ALT_ALLELES + 1)

  return {
    sv_is_precise: info.has('PRECISE') ? 1 : 0,
    cipos_left: ciposL,
    cipos_right: ciposR,
    ciend_left: ciendL,
    ciend_right: ciendR,
    support: parseIntOrNull(info.get('SUPPORT')),
    coverage: parseStringOrNull(info.get('COVERAGE')),
    strand: parseStringOrNull(info.get('STRAND')),
    stdev_len: parseFloatOrNull(info.get('STDEV_LEN')),
    stdev_pos: parseFloatOrNull(info.get('STDEV_POS')),
    vaf: parseFloatOrNull(info.get('VAF')),
    dr: parseIntOrNull(formatRaw.get('DR')),
    dv: parseIntOrNull(formatRaw.get('DV')),
    pe_support:
      prParts !== undefined && prParts !== null && prParts.length >= 2
        ? parseIntOrNull(prParts[1])
        : null,
    sr_support:
      srParts !== undefined && srParts !== null && srParts.length >= 2
        ? parseIntOrNull(srParts[1])
        : null,
    event_id: parseStringOrNull(info.get('EVENT')),
    mate_id: parseStringOrNull(info.get('MATEID'))
  }
}

export function extractCnvFields(
  info: Map<string, string>,
  formatRaw: Map<string, string>
): CnvExtensionRow {
  const cn = parseIntOrNull(formatRaw.get('CN')) ?? parseIntOrNull(info.get('CN'))

  let hoRef: number | null = null
  let hoAlt: number | null = null
  const hoVal = formatRaw.get('HO')
  if (hoVal !== undefined) {
    const parts = splitBounded(hoVal, ',', MAX_VCF_ALT_ALLELES + 1)
    if (parts !== null && parts.length >= 2) {
      hoRef = parseFloatOrNull(parts[0])
      hoAlt = parseFloatOrNull(parts[1])
    }
  }

  return {
    copy_number: cn,
    // CNVkit and gCNV intervals write CNQ, gCNV segments QS (their GQ, if any, is not
    // the quality of the copy number); Spectre writes GQ.
    copy_number_quality:
      parseIntOrNull(formatRaw.get('CNQ')) ??
      parseIntOrNull(formatRaw.get('QS')) ??
      parseIntOrNull(formatRaw.get('GQ')),
    homozygosity_ref: hoRef,
    homozygosity_alt: hoAlt,
    sm: parseFloatOrNull(formatRaw.get('SM')),
    bin_count: parseIntOrNull(formatRaw.get('BC'))
  }
}

export function extractStrFields(
  info: Map<string, string>,
  formatRaw: Map<string, string>
): StrExtensionRow {
  return {
    repeat_id: parseStringOrNull(info.get('REPID')),
    variant_catalog_id: parseStringOrNull(info.get('VARID')),
    repeat_unit: parseStringOrNull(info.get('RU')),
    display_repeat_unit: parseStringOrNull(info.get('DisplayRU')),
    ref_copies: parseFloatOrNull(info.get('REF')),
    alt_copies: parseStringOrNull(formatRaw.get('REPCN')),
    repeat_length: parseIntOrNull(info.get('RL')),
    str_status: parseStringOrNull(info.get('STR_STATUS')),
    normal_max: parseIntOrNull(info.get('STR_NORMAL_MAX')),
    pathologic_min: parseIntOrNull(info.get('STR_PATHOLOGIC_MIN')),
    disease: parseStringOrNull(info.get('Disease')),
    inheritance_mode: parseStringOrNull(info.get('InheritanceMode')),
    source_display: parseStringOrNull(info.get('SourceDisplay')),
    rank_score: parseStringOrNull(info.get('RankScore')),
    locus_coverage: parseFloatOrNull(formatRaw.get('LC')),
    support_type: parseStringOrNull(formatRaw.get('SO')),
    confidence_interval: parseStringOrNull(formatRaw.get('REPCI'))
  }
}
