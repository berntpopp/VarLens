/**
 * Cohort filters on what one carrier has, shared by SQLite and PostgreSQL.
 *
 * A cohort row is one variant over all cases. A filter on a tag, an annotation,
 * an inheritance mode, an INFO field or an SV/CNV/STR field asks about a case,
 * so a row matches when at least one carrier meets ALL of them: one `EXISTS`
 * over the carrier rows of the summary row, never one per filter. That is the
 * variant the case view shows for this case under the same filters.
 *
 * - Several tags: any of them, as in the case view. A tag is a carrier's own.
 * - Annotation scope `case`: the carrier's own annotation. `all` (the cohort
 *   default): the carrier's own or the global one.
 * - Family modes are judged once per family the carrier belongs to, for its
 *   proband and its affected siblings: the modes ask what a child inherited,
 *   which has no answer for a parent or an unrelated member. A carrier without
 *   a family matches none; de novo needs both parents (inheritance-sql.ts).
 * - The second variant of a compound het is looked for among the carrier's
 *   variants that pass every other filter, as in the case view (#579).
 *
 * The carrier counts and frequencies of a row stay those of all carriers.
 */
import type { CohortSearchParams } from '../types/cohort'
import { isTrioMode } from '../types/inheritance'
import type { SqlDialect } from './chromosome-order'
import { carrierRowSql, HET_GT_SQL, HOM_GT_SQL } from './genotype-dosage'
import {
  autosomalDominantSql,
  autosomalRecessiveSql,
  candidateCompoundHetGenesSql,
  compoundHetPairIdsOfFamiliesSql,
  deNovoSql,
  QUALIFYING_ROW_COLUMNS,
  xDominantSql,
  xHemizygousSql,
  xRecessiveSql,
  type DeNovoQualityThresholds,
  type TrioSqlContext
} from './inheritance-sql'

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

const hasTags = (params: CohortSearchParams): boolean => (params.tag_ids?.length ?? 0) > 0

/** Every condition on the carrier except inheritance, in the order they bind. */
function carrierConditions(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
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

/** The carrier rows of the summary row `cvs`, joined to their (ready) cases. */
function carrierJoinSql(ctx: CohortCarrierSqlContext): { from: string; on: string } {
  const ready = ctx.dialect === 'sqlite' ? " AND cc.import_status = 'ready'" : ''
  return {
    from: `${ctx.table('variants')} cv
        JOIN ${ctx.table('cases')} cc ON cc.id = cv.case_id${ready}`,
    on: `cv.chr = cvs.chr AND cv.pos = cvs.pos AND cv.ref = cvs.ref AND cv.alt = cvs.alt
          AND cv.variant_type = cvs.variant_type AND cc.genome_build = cvs.genome_build
          AND ${carrierRowSql(CARRIER_ROW)}`
  }
}

/** A number as a literal: the de novo thresholds appear several times in one predicate. */
function numberSql(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Cohort filter: not a finite number')
  return String(value)
}

/** Membership `fam` is that of a child of the selected family, or of any. */
function childSql(params: CohortSearchParams): string {
  const group =
    params.analysis_group_id != null
      ? ` AND fam.group_id = ${numberSql(params.analysis_group_id)}`
      : ''
  return `(fam.role = 'proband' OR (fam.role = 'sibling' AND fam.affected_status = 'affected'))${group}`
}

/**
 * Conditions on the summary row that a match on a tag or an annotation meets.
 * They cost little and spare most rows the `EXISTS`.
 */
function rowPrefilters(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
  const conditions: string[] = []
  const flag = ctx.dialect === 'sqlite' ? '1' : 'true'
  if (params.starred_only === true) conditions.push(`cvs.has_star = ${flag}`)
  if (params.has_comment === true) conditions.push(`cvs.has_comment = ${flag}`)
  if ((params.acmg_classifications?.length ?? 0) > 0) conditions.push('cvs.acmg_best IS NOT NULL')
  if (hasTags(params)) {
    conditions.push(`(cvs.chr, cvs.pos) IN (
          SELECT tv.chr, tv.pos FROM ${ctx.table('variant_tags')} tt
          JOIN ${ctx.table('variants')} tv ON tv.id = tt.variant_id
          WHERE tt.tag_id IN (${tagIdList(params, ctx)})
        )`)
  }
  return conditions
}

/**
 * The carrier rows that pass every other filter: where the variants of a
 * compound het must come from. `perFamily` repeats a row for each of its families.
 */
function qualifyingRowsSql(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext,
  perFamily: boolean
): string {
  const { from, on } = carrierJoinSql(ctx)
  const family = perFamily
    ? `
        JOIN ${ctx.table('analysis_group_members')} fam
          ON fam.case_id = cv.case_id AND ${childSql(params)}`
    : ''
  const columns = QUALIFYING_ROW_COLUMNS.map((column) => `cv.${column}`)
  if (perFamily) columns.push('fam.group_id')
  const summary = ctx.summaryRows()
  const summaryConditions = [...summary.conditions, ...rowPrefilters(params, ctx)]
  // Without a condition on the summary row, every carrier row has one: no need to join it.
  const summaryJoin =
    summaryConditions.length > 0
      ? `
        JOIN (SELECT cvs.* FROM ${summary.from} WHERE ${summaryConditions.join(' AND ')}) cvs
          ON ${on}`
      : ''
  const rows = `SELECT ${columns.join(', ')}
        FROM ${from}${family}${summaryJoin}`
  const conditions = [
    `cv.gt_num IN ${HET_GT_SQL}`,
    'cv.gene_symbol IS NOT NULL',
    ...carrierConditions(params, ctx)
  ]
  return `(${rows}
        WHERE ${conditions.join('\n          AND ')})`
}

/**
 * The `columns` of the carrier are in the rows of `select`, a query on its own that
 * may return a million rows: it must run once, and each carrier look its row up.
 *
 * - SQLite would build the list twice, to seek an index as well; the unary plus
 *   leaves it no index.
 * - PostgreSQL hashes the list only when it expects a small one, and walks it for
 *   every carrier otherwise. It expects ten rows of `unnest`, whatever the array
 *   holds. `IS TRUE` keeps it from turning the lookup into a join.
 */
function inListSql(columns: string[], select: string, dialect: SqlDialect): string {
  const row = columns.map((column) => `${dialect === 'sqlite' ? '+' : ''}cv.${column}`)
  if (dialect === 'sqlite') return `(${row.join(', ')}) IN (${select})`
  const arrays = columns.map((column) => `array_agg(s.${column}) AS ${column}_list`)
  const lists = columns.map((column) => `l.${column}_list`)
  return `((${row.join(', ')}) IN (
          SELECT u.* FROM (SELECT ${arrays.join(', ')} FROM (${select}) s) l,
            unnest(${lists.join(', ')}) u
        )) IS TRUE`
}

function deNovoThresholds(params: CohortSearchParams): DeNovoQualityThresholds {
  const literal = (value: number | undefined): string | undefined =>
    value === undefined ? undefined : numberSql(value)
  return {
    minGq: literal(params.de_novo_min_gq),
    minDp: literal(params.de_novo_min_dp),
    minProbandAb: literal(params.de_novo_min_ab),
    maxParentAb: literal(params.de_novo_max_parent_ab)
  }
}

function soloModeConditions(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
  const modes = params.inheritance_modes ?? []
  const conditions: string[] = []
  if (modes.includes('homozygous')) conditions.push(`cv.gt_num IN ${HOM_GT_SQL}`)
  if (modes.includes('heterozygous')) conditions.push(`cv.gt_num IN ${HET_GT_SQL}`)
  if (modes.includes('x_hemizygous')) {
    conditions.push(xHemizygousSql(CARRIER_ROW, ctx.table('case_metadata')))
  }
  if (modes.includes('candidate_compound_het')) {
    const genes = candidateCompoundHetGenesSql(qualifyingRowsSql(params, ctx, false))
    conditions.push(
      `(cv.gt_num IN ${HET_GT_SQL} AND ${inListSql(['case_id', 'gene_symbol'], genes, ctx.dialect)})`
    )
  }
  return conditions
}

/** The family modes, judged for the membership `fam` of the carrier; one `EXISTS` per carrier. */
function familyModeConditions(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
  const modes = params.inheritance_modes ?? []
  const trio: TrioSqlContext = {
    variants: ctx.table('variants'),
    members: ctx.table('analysis_group_members'),
    cases: ctx.table('cases'),
    caseMetadata: ctx.table('case_metadata'),
    caseParam: 'cv.case_id',
    groupParam: 'fam.group_id'
  }
  // SQLite keeps the order of a CROSS JOIN: the parents first, then one row of each.
  const join = ctx.dialect === 'sqlite' ? 'CROSS JOIN' : 'JOIN'
  const inFamily: string[] = []
  if (modes.includes('de_novo')) {
    inFamily.push(deNovoSql(trio, CARRIER_ROW, deNovoThresholds(params), join))
  }
  if (modes.includes('autosomal_recessive')) {
    inFamily.push(autosomalRecessiveSql(trio, CARRIER_ROW))
  }
  if (modes.includes('autosomal_dominant')) {
    inFamily.push(autosomalDominantSql(trio, CARRIER_ROW))
  }
  if (modes.includes('x_recessive')) inFamily.push(xRecessiveSql(trio, CARRIER_ROW))
  if (modes.includes('x_dominant')) inFamily.push(xDominantSql(trio, CARRIER_ROW))

  const conditions: string[] = []
  if (inFamily.length > 0) {
    conditions.push(`EXISTS (
          SELECT 1 FROM ${ctx.table('analysis_group_members')} fam
          WHERE fam.case_id = cv.case_id AND ${childSql(params)}
            AND (${inFamily.join('\n          OR ')})
        )`)
  }
  if (modes.includes('compound_het')) {
    const rows = qualifyingRowsSql(params, ctx, true)
    const ids = compoundHetPairIdsOfFamiliesSql(trio, rows, join)
    conditions.push(inListSql(['id'], ids, ctx.dialect))
  }
  return conditions
}

/** What the summary row itself must have for some mode to match; null when nothing is known. */
function inheritancePrefilter(modes: readonly string[]): string | null {
  const onX = "cvs.chr IN ('X', 'chrX')"
  const required: Record<string, string> = {
    homozygous: 'cvs.hom_count > 0',
    autosomal_recessive: 'cvs.hom_count > 0',
    x_hemizygous: onX,
    x_recessive: onX,
    x_dominant: onX
  }
  const conditions = modes.map((mode) => required[mode])
  if (conditions.length === 0 || conditions.includes(undefined as never)) return null
  return `(${[...new Set(conditions)].join(' OR ')})`
}

/**
 * WHERE conditions on `cvs` for every carrier filter of `params`; none when it
 * has none. Add them after all other conditions: `ctx.summaryRows` must
 * already hold those.
 */
export function cohortCarrierConditions(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext
): string[] {
  const modes = params.inheritance_modes ?? []
  const before = rowPrefilters(params, ctx)
  const byMode = inheritancePrefilter(modes)
  if (byMode !== null) before.push(byMode)
  const carrier = carrierConditions(params, ctx)
  const onlyCarrierFilter = carrier.length === 0
  if (modes.length > 0 && modes.every(isTrioMode)) {
    carrier.push(`cv.case_id IN (
          SELECT fam.case_id FROM ${ctx.table('analysis_group_members')} fam
          WHERE ${childSql(params)}
        )`)
  }
  if (modes.length > 0) {
    const conditions = [
      ...soloModeConditions(params, ctx),
      ...(modes.some(isTrioMode) ? familyModeConditions(params, ctx) : [])
    ]
    // A mode this version does not know matches nothing: never fall back to unfiltered.
    carrier.push(conditions.length > 0 ? `(${conditions.join('\n          OR ')})` : '1 = 0')
  }
  if (carrier.length === 0) return before
  const { from, on } = carrierJoinSql(ctx)
  // OFFSET 0 keeps PostgreSQL from making this a join. It cannot tell how few rows a
  // mode keeps, and then compares every summary row with every carrier row.
  const exists = `EXISTS (
        SELECT 1 FROM ${from}
        WHERE ${on}
          AND ${carrier.join('\n          AND ')}
        ${ctx.dialect === 'postgres' ? 'OFFSET 0' : ''}
      )`
  // The summary's own count answers most rows when nothing else is asked of the carrier.
  const hetAlone = onlyCarrierFilter && modes.includes('heterozygous')
  return [...before, hetAlone ? `(cvs.het_count > 0 OR ${exists})` : exists]
}
