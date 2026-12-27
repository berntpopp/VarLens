/**
 * What the cohort's tag, annotation and row filters ask of one carrier row `cv`, and of its
 * summary row `cvs`, shared by SQLite and PostgreSQL. How they make up a search, together
 * with the inheritance modes: cohort-carrier-filter-sql.ts.
 */
import type { CohortSearchParams } from '../types/cohort'
import type { SqlDialect } from './chromosome-order'
import type { CompoundHetIndexRead } from './compound-het-window-sql'
import { carrierRowSql } from './genotype-dosage'

/** Alias of the carrier row (`variants`) that row conditions refer to. */
export const CARRIER_ROW = 'cv'

export interface CohortCarrierSqlContext {
  dialect: SqlDialect
  /** The (schema-qualified) name of a table. */
  table: (name: string) => string
  /** Binds a value and returns its placeholder. Positional: call in text order. */
  bind: (value: string | number) => string
  /** Conditions on {@link CARRIER_ROW} from other modules (INFO, SV/CNV/STR); binds on every call. */
  rowConditions: () => string[]
  /** The summary rows `cvs` that every other filter keeps; binds on every call. */
  summaryRows: () => { from: string; conditions: string[] }
  /**
   * The compound-het index has every case and family the modes need (compound-het-index-sql.ts);
   * null and the carriers are read.
   */
  compoundHet?: CompoundHetIndexRead | null
}

/** One predicate on `starred`, the comment or the class, for each annotation table. */
interface AnnotationPredicate {
  perCase: () => string
  global: () => string
}

function annotationPredicates(
  params: CohortSearchParams,
  bind: CohortCarrierSqlContext['bind']
): AnnotationPredicate[] {
  const predicates: AnnotationPredicate[] = []
  if (params.starred_only === true) {
    predicates.push({ perCase: () => 'cva.starred = 1', global: () => 'va.starred = 1' })
  }
  if (params.has_comment === true) {
    predicates.push({
      perCase: () => "cva.per_case_comment IS NOT NULL AND cva.per_case_comment <> ''",
      global: () => "va.global_comment IS NOT NULL AND va.global_comment <> ''"
    })
  }
  const classes = params.acmg_classifications ?? []
  if (classes.length > 0) {
    const inClasses = (alias: string): string =>
      `${alias}.acmg_classification IN (${classes.map(bind).join(', ')})`
    predicates.push({ perCase: () => inClasses('cva'), global: () => inClasses('va') })
  }
  return predicates
}

function annotationConditions(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
  return annotationPredicates(params, ctx.bind).map(({ perCase, global }) => {
    const own = `EXISTS (
          SELECT 1 FROM ${ctx.table('case_variant_annotations')} cva
          WHERE cva.case_id = cv.case_id AND cva.variant_id = cv.id AND ${perCase()}
        )`
    if (params.annotation_scope === 'case') return own
    return `(${own} OR EXISTS (
          SELECT 1 FROM ${ctx.table('variant_annotations')} va
          WHERE va.chr = cv.chr AND va.pos = cv.pos AND va.ref = cv.ref AND va.alt = cv.alt
            AND va.genome_build = cc.genome_build AND ${global()}
        ))`
  })
}

function tagIdList(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string {
  return (params.tag_ids ?? []).map(ctx.bind).join(', ')
}

export const hasTags = (params: CohortSearchParams): boolean => (params.tag_ids?.length ?? 0) > 0

/** Every condition on the carrier except inheritance, in the order they bind. */
export function carrierConditions(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext
): string[] {
  const conditions: string[] = []
  if (hasTags(params)) {
    conditions.push(`EXISTS (
          SELECT 1 FROM ${ctx.table('variant_tags')} vt
          WHERE vt.case_id = cv.case_id AND vt.variant_id = cv.id
            AND vt.tag_id IN (${tagIdList(params, ctx)})
        )`)
  }
  conditions.push(...annotationConditions(params, ctx), ...ctx.rowConditions())
  return conditions
}

/**
 * The carrier rows of the summary row `cvs`, joined to their (ready) cases. `hint` tells
 * SQLite which index of the carriers to use.
 */
export function carrierJoinSql(
  ctx: CohortCarrierSqlContext,
  hint = ''
): { from: string; on: string } {
  const ready = ctx.dialect === 'sqlite' ? " AND cc.import_status = 'ready'" : ''
  return {
    from: `${ctx.table('variants')} cv${hint}
        JOIN ${ctx.table('cases')} cc ON cc.id = cv.case_id${ready}`,
    on: `cv.chr = cvs.chr AND cv.pos = cvs.pos AND cv.ref = cvs.ref AND cv.alt = cvs.alt
          AND cv.variant_type = cvs.variant_type AND cc.genome_build = cvs.genome_build
          AND ${carrierRowSql(CARRIER_ROW)}`
  }
}

/** Conditions on the flags of the summary row that a match on an annotation meets. */
export function flagPrefilters(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
  const conditions: string[] = []
  const flag = ctx.dialect === 'sqlite' ? '1' : 'true'
  if (params.starred_only === true) conditions.push(`cvs.has_star = ${flag}`)
  if (params.has_comment === true) conditions.push(`cvs.has_comment = ${flag}`)
  if ((params.acmg_classifications?.length ?? 0) > 0) conditions.push('cvs.acmg_best IS NOT NULL')
  return conditions
}

/**
 * Conditions on the summary row that a match on a tag or an annotation meets.
 * They cost little and spare most rows the `EXISTS`.
 */
export function rowPrefilters(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
  const conditions = flagPrefilters(params, ctx)
  if (hasTags(params)) {
    conditions.push(`(cvs.chr, cvs.pos) IN (
          SELECT tv.chr, tv.pos FROM ${ctx.table('variant_tags')} tt
          JOIN ${ctx.table('variants')} tv ON tv.id = tt.variant_id
          WHERE tt.tag_id IN (${tagIdList(params, ctx)})
        )`)
  }
  return conditions
}
