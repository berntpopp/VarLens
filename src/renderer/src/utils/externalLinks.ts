/**
 * External database URL builders
 *
 * Pure functions that construct URLs for external genomic databases from variant data.
 * Each function returns string | null (null when required data is missing).
 */

import {
  canonicalGenomeBuildId,
  genomeBuildLinks
} from '../../../shared/config/genome-builds.config'
import { normalizeContigName } from '../../../shared/sql/chromosome-order'
import { bareContig } from '../../../shared/utils/contig'

/**
 * UCSC name of a stored contig. A stored `M`/`chrM` is already UCSC's (in a
 * GRCh37 case it is hg19's own NC_001807); an `MT` is rCRS, which each build
 * names in its config (hg38 chrM, hg19 chrMT).
 */
function ucscContig(stored: string | null, bare: string, rcrsMito: string): string {
  if (bare === '') return ''
  if (bare !== 'MT') return `chr${bare}`
  return normalizeContigName(stored ?? '') === 'M' ? 'chrM' : rcrsMito
}

/** Genome build type for variant data */
export type GenomeBuild = 'GRCh37' | 'GRCh38'

/**
 * Resolve a variant/case/cohort genome build string to a link-supported build,
 * falling back to the user's configured fallback build when absent or unknown.
 */
export function resolveLinkGenomeBuild(
  build: string | null | undefined,
  fallback: GenomeBuild
): GenomeBuild {
  if (build == null || build === '') return fallback
  const canonical = canonicalGenomeBuildId(build)
  return canonical === 'GRCh37' || canonical === 'GRCh38' ? canonical : fallback
}

/** The row fields link templates may reference (case, cohort, or shortlist). */
export interface LinkSubject {
  chr: string | null
  pos: number | null
  ref: string | null
  alt: string | null
  gene_symbol?: string | null
  omim_mim_number?: string | null
  omim_id?: string | null
  genome_build?: string | null
}

/**
 * Build OMIM entry page URL by MIM number
 * @param mimNumber - OMIM MIM number
 * @returns OMIM entry URL or null if MIM number missing
 */
export function buildOmimUrl(mimNumber: string | null): string | null {
  if (mimNumber == null || mimNumber === '') {
    return null
  }

  const encodedMim = encodeURIComponent(mimNumber)
  return `https://omim.org/entry/${encodedMim}`
}

/**
 * Variant data interface for URL template resolution
 */
export interface VariantLinkData {
  chr: string | null
  pos: number | null
  ref: string | null
  alt: string | null
  gene_symbol: string | null
  mim_number?: string | null
}

/** Convert a case, cohort, or shortlist row into URL template data. */
export function toVariantLinkData(item: LinkSubject): VariantLinkData {
  return {
    chr: item.chr ?? null,
    pos: item.pos ?? null,
    ref: item.ref ?? null,
    alt: item.alt ?? null,
    gene_symbol: item.gene_symbol ?? null,
    mim_number: item.omim_mim_number ?? item.omim_id ?? null
  }
}

/**
 * Resolve a URL template with variant data
 * @param template - URL template with variable placeholders
 * @param data - Variant data to substitute
 * @param build - Genome build
 * @param requiredFields - List of required field names
 * @returns Resolved URL or null if required data missing
 */
export function resolveUrlTemplate(
  template: string,
  data: VariantLinkData,
  build: GenomeBuild,
  requiredFields: string[]
): string | null {
  // Map field names to data values
  const fieldMap: Record<string, string | number | null | undefined> = {
    chr: data.chr,
    pos: data.pos,
    ref: data.ref,
    alt: data.alt,
    gene: data.gene_symbol,
    mim_number: data.mim_number
  }

  // Check required fields are present and valid
  for (const fieldName of requiredFields) {
    const value = fieldMap[fieldName]
    if (value == null || value === '' || value === 0) {
      return null
    }
  }

  // Build variable map for substitution
  const {
    ucscDb: buildUcsc,
    gnomadDataset: datasetGnomad,
    ucscRcrsMito,
    ensemblHost
  } = genomeBuildLinks(build)
  // `{chr}` is the bare (Ensembl/GRC) name whatever the stored form, so a
  // template's own `chr{chr}` never doubles the prefix; `{chr_ucsc}` is UCSC's.
  const chr = data.chr == null || data.chr === '' ? '' : bareContig(data.chr)
  const posStart = Math.max(1, (data.pos ?? 0) - 25)
  const posEnd = (data.pos ?? 0) + 25

  const variables: Record<string, string> = {
    chr,
    chr_ucsc: ucscContig(data.chr, chr, ucscRcrsMito),
    pos: String(data.pos ?? ''),
    ref: encodeURIComponent(data.ref ?? ''),
    alt: encodeURIComponent(data.alt ?? ''),
    gene: encodeURIComponent(data.gene_symbol ?? ''),
    mim_number: encodeURIComponent(data.mim_number ?? ''),
    build: build,
    build_ucsc: buildUcsc,
    dataset_gnomad: datasetGnomad,
    ensembl_host: ensemblHost,
    pos_start: String(posStart),
    pos_end: String(posEnd)
  }

  // Replace all variables in template
  let resolved = template
  for (const [key, value] of Object.entries(variables)) {
    resolved = resolved.split(`{${key}}`).join(value)
  }

  return resolved
}
