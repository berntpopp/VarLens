/**
 * What a variant list reads, taken from the request it sends: which changes
 * can add, remove or reorder its rows. The case table, the cohort table and the
 * shortlist's gates share this one map. A request field without an entry is a
 * type error; `tests/main/storage/list-reads.test.ts` checks the entries against
 * the databases.
 */
import type { VariantFilter } from '../../../shared/types/api'
import type { AnnotationChangeEvent } from '../../../shared/types/annotation-events'
import type { CaseChangeEvent } from '../../../shared/types/case-events'
import type { CohortSearchParams } from '../../../shared/types/cohort'
import { isTrioMode } from '../../../shared/types/inheritance'

type AnnotationKind = Exclude<AnnotationChangeEvent['kind'], 'any'>
type CaseKind = Extract<
  CaseChangeEvent['kind'],
  /** `stored`: a case came or went; the figures over all cases follow (summary event). */
  'sex' | 'hpo' | 'panels' | 'families' | 'stored'
>
export type Read = AnnotationKind | CaseKind

/** How a list is asked for, not which rows it has. */
type Paging =
  'limit' | 'offset' | 'cursor' | 'sort_by' | 'sort_order' | '_count_needed' | 'panel_intervals'

/** The filters of both views, as sent. */
export type ListRequest = Omit<VariantFilter, 'case_id' | Paging> & Omit<CohortSearchParams, Paging>

const TAGS: readonly Read[] = ['tag', 'tag-list']
const NOTHING: readonly Read[] = []

/** Of an active filter. */
export const FIELD_READS: {
  [K in keyof Required<ListRequest>]:
    readonly Read[] | ((value: NonNullable<ListRequest[K]>) => readonly Read[])
} = {
  gene_symbol: ['transcript'],
  search_query: ['transcript'],
  search_term: ['transcript'],
  consequence: ['transcript'],
  consequences: ['transcript'],
  funcs: ['transcript'],
  clinvars: NOTHING,
  gnomad_af_max: NOTHING,
  cadd_min: NOTHING,
  chr: NOTHING,
  pos: NOTHING,
  ref: NOTHING,
  alt: NOTHING,
  genome_build: NOTHING,
  variant_type: NOTHING,
  exact_variant_type: NOTHING,
  max_internal_af: ['stored'],
  carrier_count_min: ['stored'],
  carrier_count_max: ['stored'],
  tag_ids: TAGS,
  starred_only: ['star'],
  has_comment: ['comment'],
  acmg_classifications: ['acmg'],
  unreviewed_hot: ['star', 'comment', 'acmg', ...TAGS, 'transcript'],
  // Only says which annotations the filters above read.
  annotation_scope: NOTHING,
  active_panel_ids: ['panels'],
  panel_padding_bp: NOTHING,
  inheritance_modes: (modes) => [
    ...(modes.length > 0 ? (['sex'] as const) : []),
    ...(modes.some(isTrioMode) ? (['families'] as const) : []),
    // Two variants of one gene.
    ...(modes.some((mode) => mode.includes('compound_het')) ? (['transcript'] as const) : [])
  ],
  // Only with a mode above.
  analysis_group_id: NOTHING,
  consider_phasing: NOTHING,
  de_novo_min_gq: NOTHING,
  de_novo_min_dp: NOTHING,
  de_novo_min_ab: NOTHING,
  de_novo_max_parent_ab: NOTHING,
  column_filters: (columns) => Object.keys(columns).flatMap(columnReads)
}

/** Of a sort or a filter on a column, in either view. */
export const COLUMN_READS: Readonly<Record<string, readonly Read[]>> = {
  chr: NOTHING,
  pos: NOTHING,
  ref: NOTHING,
  alt: NOTHING,
  end_pos: NOTHING,
  variant_type: NOTHING,
  gt_num: NOTHING,
  qual: NOTHING,
  filter: NOTHING,
  caller: NOTHING,
  sv_type: NOTHING,
  sv_length: NOTHING,
  gnomad_af: NOTHING,
  cadd: NOTHING,
  cadd_phred: NOTHING,
  clinvar: NOTHING,
  omim_mim_number: NOTHING,
  hpo_match: NOTHING,
  transcript: ['transcript'],
  gene_symbol: ['transcript'],
  consequence: ['transcript'],
  func: ['transcript'],
  cdna: ['transcript'],
  aa_change: ['transcript'],
  hpo_sim_score: ['transcript'],
  moi: ['transcript'],
  phenotype_score: ['transcript', 'hpo'],
  acmg: ['acmg'],
  acmg_best: ['acmg'],
  carrier_count: ['stored'],
  cohort_frequency: ['stored'],
  het_count: ['stored'],
  hom_count: ['stored']
}

/** Other columns (INFO fields, `sv.support`, ...) hold what was imported. */
const columnReads = (key: string): readonly Read[] =>
  Object.prototype.hasOwnProperty.call(COLUMN_READS, key) ? COLUMN_READS[key] : NOTHING

const isActive = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  value !== '' &&
  value !== false &&
  !(Array.isArray(value) && value.length === 0)

export function readsOf(
  request: ListRequest,
  sortBy: ReadonlyArray<{ key: string }> = []
): ReadonlySet<Read> {
  const reads = new Set<Read>(sortBy.flatMap(({ key }) => columnReads(key)))
  for (const [field, value] of Object.entries(request)) {
    if (!isActive(value)) continue
    const entry = FIELD_READS[field as keyof ListRequest] as
      readonly Read[] | ((value: unknown) => readonly Read[]) | undefined
    for (const read of typeof entry === 'function' ? entry(value) : (entry ?? [])) reads.add(read)
  }
  return reads
}

const ANNOTATION_KINDS = Object.keys({
  star: true,
  comment: true,
  acmg: true,
  evidence: true,
  tag: true,
  'tag-list': true,
  transcript: true
} satisfies Record<AnnotationKind, true>) as AnnotationKind[]

/**
 * Such a change can add, remove or reorder rows. A global annotation is read by
 * a comment filter, by one on stars or classes only when these count too
 * (`readsGlobal`), and it is no tag or transcript.
 */
export function readsChange(
  reads: ReadonlySet<Read>,
  { kind, global }: Pick<AnnotationChangeEvent, 'kind' | 'global'>,
  readsGlobal: boolean
): boolean {
  return (kind === 'any' ? ANNOTATION_KINDS : [kind]).some((one) => {
    if (!reads.has(one)) return false
    if (global === undefined || one === 'comment') return true
    return readsGlobal && (one === 'star' || one === 'acmg')
  })
}
