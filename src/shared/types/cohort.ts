import type { ColumnFiltersParam } from './column-filters'

/**
 * Cohort analysis types for Varlens
 *
 * Types for aggregated variant analysis across multiple cases.
 */

/**
 * The six fields that identify one cohort row: the primary key of
 * `cohort_variant_summary` on both backends.
 */
export interface CohortVariantIdentity {
  /** Chromosome */
  chr: string
  /** Genomic position */
  pos: number
  /** Reference allele */
  ref: string
  /** Alternate allele */
  alt: string
  /** Stored variant type: snv, indel, sv, cnv or str */
  variant_type: string
  /** Genome build of the carrying cases, e.g. GRCh38 */
  genome_build: string
}

/**
 * Aggregated variant across all cases in the cohort
 */
export interface CohortVariant extends CohortVariantIdentity {
  /** Gene symbol (nullable) */
  gene_symbol: string | null
  /** cDNA HGVS notation (nullable) */
  cdna: string | null
  /** Protein change HGVS notation (nullable) */
  aa_change: string | null
  /** Number of cases carrying this variant */
  carrier_count: number
  /** Total number of cases in database */
  total_cases: number
  /** Allele frequency across cohort (carrier_count / total_cases) */
  cohort_frequency: number
  /** Number of heterozygous carriers */
  het_count: number
  /** Number of homozygous carriers */
  hom_count: number
  /** Opaque row key, built at read time by `cohortVariantKey`; never parse it */
  variant_key: string

  // Annotation columns (aggregated: MAX value across carriers)
  /** Impact level: HIGH, MODERATE, LOW, MODIFIER (nullable) */
  consequence: string | null
  /** Functional consequence type (nullable) */
  func: string | null
  /** ClinVar clinical significance (nullable) */
  clinvar: string | null
  /** gnomAD allele frequency (nullable) */
  gnomad_af: number | null
  /** CADD phred score (nullable) */
  cadd_phred: number | null
  /** Transcript ID (nullable) */
  transcript: string | null
  /** OMIM ID (nullable) */
  omim_id: string | null

  // SV/CNV call context (#573, #539); null for SNVs or when not reported
  /** End of the representative carrier's call (summary column) */
  end_pos?: number | null
  /** SV type (DEL, DUP, INV, BND, ...) of the carriers' calls */
  sv_type?: string | null
  /** Unsigned call length of the carriers at this end position */
  sv_length?: number | null
  /** Tags any carrier case gave this variant (set by table page reads, #125) */
  tag_ids?: number[]
  /** Best stored HPO phenotype score over the carriers (each by its own terms) */
  phenotype_score?: number | null
}

/**
 * Individual case carrying a specific variant (for drill-down)
 */
export interface CohortCarrier {
  /** Case ID */
  case_id: number
  /** Case name */
  case_name: string
  /** Genotype (e.g., "0/1", "1/1") */
  gt_num: string

  // This carrier's own call metrics (#539); null when the caller did not report them
  qual?: number | null
  gq?: number | null
  dp?: number | null
  filter?: string | null
  caller?: string | null
  end_pos?: number | null
  /** Unsigned call length */
  sv_length?: number | null
  /** SV supporting reads */
  sv_support?: number | null
  /** SV variant allele fraction */
  sv_vaf?: number | null
  copy_number?: number | null
}

/**
 * Cohort-level summary statistics
 */
export interface CohortSummary {
  /** Total number of cases in database */
  total_cases: number
  /** Total variant observations (sum across all cases) */
  total_variants: number
  /** Number of unique variants (distinct chr:pos:ref:alt) */
  unique_variants: number
  /** Average variants per case */
  avg_variants_per_case: number
  /** Number of distinct genes with variants */
  genes_with_variants: number
  /** Number of starred variant annotations (global) */
  starred_variants: number
  /** ACMG classification distribution (global) */
  acmg_counts: {
    pathogenic: number
    likely_pathogenic: number
    vus: number
    likely_benign: number
    benign: number
  }
  /**
   * `staleSummary`: the cohort summary is being rebuilt, so the figures
   * maintained with it (unique variants, genes with variants) may lag.
   */
  warnings?: { staleSummary?: boolean }
}

/**
 * Gene-level burden analysis (for Plan 02)
 */
export interface GeneBurden {
  /** Gene symbol */
  gene_symbol: string
  /** Total variant observations in this gene */
  variant_count: number
  /** Number of unique variants in this gene */
  unique_variant_count: number
  /** Number of cases with variants in this gene */
  affected_case_count: number
  /** Total cases in cohort */
  total_cases: number
}

/**
 * Paginated result for cohort queries
 */
export interface CohortPaginatedResult {
  /** Array of cohort variants */
  data: CohortVariant[]
  /** Total count of matching variants */
  total_count: number
  /** `total_count` is the total although the request did not need it: reading the page told it. */
  counted?: true
  /**
   * Optional same-load read warnings (Sprint A PR-3 C5). `staleSummary` is set
   * when the materialised cohort summary was served while a background rebuild
   * runs, so the renderer can surface a "refreshing" hint.
   */
  warnings?: { staleSummary?: boolean }
  /**
   * Keyset paging (default `carrier_count DESC` sort only): pass as `cursor`
   * when requesting the page that directly follows this one. Present when the
   * page was full. `paging: 'keyset'` marks a page served by a cursor seek.
   */
  next_cursor?: string
  paging?: 'keyset'
}

/**
 * Filters on what one case has, as in the case view. A cohort row matches when
 * at least one carrier meets all of them, together with the INFO and SV/CNV/STR
 * column filters (src/shared/sql/cohort-carrier-filter-sql.ts).
 */
export interface CohortCaseFilterParams {
  /** A carrier has at least one of these tags on the variant */
  tag_ids?: number[]
  /** Show only starred variants */
  starred_only?: boolean
  /** Show only variants with comments */
  has_comment?: boolean
  /** Filter by ACMG classifications */
  acmg_classifications?: string[]
  /** Annotations the three filters above read: a carrier's own, or also the global one (default) */
  annotation_scope?: 'case' | 'all'
  /** A carrier has the variant in one of these modes (src/shared/types/inheritance.ts) */
  inheritance_modes?: string[]
  /** The family the family modes are judged in; absent = every family */
  analysis_group_id?: number
  /** Never changes which rows match, as in the case view */
  consider_phasing?: boolean
  de_novo_min_gq?: number
  de_novo_min_dp?: number
  de_novo_min_ab?: number
  de_novo_max_parent_ab?: number
}

/**
 * Search/filter parameters for cohort queries
 */
export interface CohortSearchParams extends CohortCaseFilterParams {
  /** Search term (gene symbol, chr:pos) */
  search_term?: string
  /** Column to sort by */
  sort_by?: string
  /** Sort direction */
  sort_order?: 'asc' | 'desc'
  /** Page size */
  limit?: number
  /** Offset for pagination: (page - 1) * limit */
  offset?: number

  // Filter parameters (matching case analysis filters)
  /** Gene symbol exact match */
  gene_symbol?: string
  /** Impact levels to include (HIGH, MODERATE, LOW) */
  consequences?: string[]
  /** Functional consequence types to include */
  funcs?: string[]
  /** ClinVar classifications to include */
  clinvars?: string[]
  /** Maximum gnomAD allele frequency */
  gnomad_af_max?: number
  /** Minimum CADD phred score */
  cadd_min?: number
  /** Maximum internal allele frequency (cohort_frequency) */
  max_internal_af?: number
  /** Minimum carrier count */
  carrier_count_min?: number
  /** Maximum carrier count (integer >= 1; absent = off) */
  carrier_count_max?: number
  /** Show only unreviewed hot variants: (HIGH or ClinVar P/LP) missing ACMG, star, comment, and tags (#149) */
  unreviewed_hot?: boolean
  /** Per-column typed filters (key = column name, value = operator + value) */
  column_filters?: ColumnFiltersParam
  /** Active panel IDs for region-based filtering */
  active_panel_ids?: number[]
  /** Padding in base pairs for panel interval computation */
  panel_padding_bp?: number
  /** Pre-computed genomic intervals from panel genes (set by IPC handler) */
  panel_intervals?: Array<{ chr: string; start: number; end: number }>
  /** Genome build to scope the cohort summary to (e.g. GRCh38, GRCh37) */
  genome_build?: string
  /** Variant type to scope the cohort summary to (snv, sv, cnv, str) */
  variant_type?: string
  /** Whether the total count needs to be recomputed (false = use cached count) */
  _count_needed?: boolean
  /**
   * Opaque keyset cursor from the previous page's `next_cursor`. Stale or
   * unsupported cursors are ignored (OFFSET fallback), so passing one is safe.
   */
  cursor?: string
}
