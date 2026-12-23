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
  membersReadySql,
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

/** Conditions on the flags of the summary row that a match on an annotation meets. */
function flagPrefilters(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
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
function rowPrefilters(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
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

/** What says nothing about the summary row: paging, and the filters on its carriers. */
const NOT_ON_SUMMARY: ReadonlySet<string> = new Set<keyof CohortSearchParams>([
  ...(['limit', 'offset', 'cursor', 'sort_by', 'sort_order', '_count_needed'] as const),
  ...(['inheritance_modes', 'analysis_group_id', 'consider_phasing'] as const),
  ...(['de_novo_min_gq', 'de_novo_min_dp', 'de_novo_min_ab', 'de_novo_max_parent_ab'] as const),
  ...(['annotation_scope', 'genome_build', 'variant_type'] as const)
])

/**
 * The build and the type, which every view selects, as conditions on the carrier; null
 * when anything else is asked of the summary row. Each carrier row has a summary row
 * of its build and type, so there is no need to join half a million of them.
 */
function buildAndTypeConditions(
  params: CohortSearchParams,
  bind: CohortCarrierSqlContext['bind']
): string[] | null {
  const isSet = (value: unknown): boolean =>
    value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0)
  if (Object.entries(params).some(([key, value]) => isSet(value) && !NOT_ON_SUMMARY.has(key))) {
    return null
  }
  const conditions: string[] = []
  const { genome_build: build, variant_type: type } = params
  if (isSet(build)) conditions.push(`cc.genome_build = ${bind(build as string)}`)
  if (type === 'snv') conditions.push("cv.variant_type IN ('snv', 'indel')")
  else if (isSet(type)) conditions.push(`cv.variant_type = ${bind(type as string)}`)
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
          ON fam.case_id = cv.case_id AND ${childSql(params)}
         AND ${membersReadySql(trioContext(ctx))}`
    : ''
  const columns = QUALIFYING_ROW_COLUMNS.map((column) => `cv.${column}`)
  if (perFamily) columns.push('fam.group_id', 'cv.variant_type', 'cc.genome_build')
  const buildAndType = buildAndTypeConditions(params, ctx.bind)
  let summaryJoin = ''
  if (buildAndType === null) {
    const summary = ctx.summaryRows()
    const summaryConditions = [...summary.conditions, ...rowPrefilters(params, ctx)]
    if (summaryConditions.length > 0) {
      summaryJoin = `
        JOIN (SELECT cvs.* FROM ${summary.from} WHERE ${summaryConditions.join(' AND ')}) cvs
          ON ${on}`
    }
  }
  const rows = `SELECT ${columns.join(', ')}
        FROM ${from}${family}${summaryJoin}`
  const conditions = [
    `cv.gt_num IN ${HET_GT_SQL}`,
    'cv.gene_symbol IS NOT NULL',
    ...(buildAndType ?? []),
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

/**
 * The tables, with the case and the family of the rows `cv` and `fam`. PostgreSQL reads
 * the members' rows without the view that leaves out unfinished cases: such a family is
 * not judged at all, and with the join to `cases` it expects one row where there are
 * half a million, and looks for each of them in turn.
 */
function trioContext(ctx: CohortCarrierSqlContext): TrioSqlContext {
  return {
    variants: ctx.table(ctx.dialect === 'postgres' ? 'variants_all' : 'variants'),
    members: ctx.table('analysis_group_members'),
    cases: ctx.table('cases'),
    caseMetadata: ctx.table('case_metadata'),
    caseParam: 'cv.case_id',
    groupParam: 'fam.group_id'
  }
}

/** SQLite keeps the order of a CROSS JOIN: the parents first, then one row of each. */
const familyJoin = (dialect: SqlDialect): 'JOIN' | 'CROSS JOIN' =>
  dialect === 'sqlite' ? 'CROSS JOIN' : 'JOIN'

/** The family modes but compound het: conditions on the carrier `cv` as member `fam`. */
function singleRowModes(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext
): Array<{ mode: string; condition: string }> {
  const trio = trioContext(ctx)
  const conditionOf: Record<string, () => string> = {
    de_novo: () => deNovoSql(trio, CARRIER_ROW, deNovoThresholds(params), familyJoin(ctx.dialect)),
    autosomal_recessive: () => autosomalRecessiveSql(trio, CARRIER_ROW),
    autosomal_dominant: () => autosomalDominantSql(trio, CARRIER_ROW),
    x_recessive: () => xRecessiveSql(trio, CARRIER_ROW),
    x_dominant: () => xDominantSql(trio, CARRIER_ROW)
  }
  return (params.inheritance_modes ?? [])
    .filter((mode) => mode in conditionOf)
    .map((mode) => ({ mode, condition: conditionOf[mode]() }))
}

/** The family modes, judged for the membership `fam` of the carrier; one `EXISTS` per carrier. */
function familyModeConditions(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string[] {
  const inFamily = singleRowModes(params, ctx).map(({ condition }) => condition)
  const conditions: string[] = []
  if (inFamily.length > 0) {
    conditions.push(`EXISTS (
          SELECT 1 FROM ${ctx.table('analysis_group_members')} fam
          WHERE fam.case_id = cv.case_id AND ${childSql(params)}
            AND (${inFamily.join('\n          OR ')})
        )`)
  }
  if (params.inheritance_modes?.includes('compound_het') === true) {
    const rows = qualifyingRowsSql(params, ctx, true)
    const ids = compoundHetPairIdsOfFamiliesSql(trioContext(ctx), rows, familyJoin(ctx.dialect))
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

/** Columns that tell one summary row from another. */
const SUMMARY_KEY = ['chr', 'pos', 'ref', 'alt', 'variant_type', 'genome_build'] as const

/**
 * Where a query with carrier filters starts: at the summary rows in their sort
 * order (`summary`: a page stops when it is full), or at the matching carriers
 * (`carriers`: all matches at once). Both find the same rows.
 */
export type CarrierLookup = 'summary' | 'carriers'

/**
 * Modes that few variants meet, or none (no family with a second affected member):
 * walking the summary for a page of them could read all of it.
 */
const SPARSE_MODES = ['de_novo', 'autosomal_dominant', 'x_recessive', 'x_dominant']

/**
 * A page starts at the carriers only when the walk may find too few rows to fill it.
 * Compound het finds all pairs either way, and PostgreSQL then counts them with the page.
 */
export function cohortPageLookup(
  { inheritance_modes }: CohortSearchParams,
  dialect: SqlDialect
): CarrierLookup {
  const modes = inheritance_modes ?? []
  const sparse = dialect === 'postgres' ? [...SPARSE_MODES, 'compound_het'] : SPARSE_MODES
  return modes.length > 0 && modes.every((mode) => sparse.includes(mode)) ? 'carriers' : 'summary'
}

interface CohortMatch {
  /** Conditions on the summary row, in addition. */
  conditions: string[]
  /** A query for the keys of the summary rows with a matching carrier, with duplicates. */
  keys: string
}

/**
 * The same rows as {@link cohortCarrierConditions}, found from the carriers. Null
 * when neither a tag nor family modes alone say where to start.
 *
 * `cohortCarrierConditions` looks at one summary row after another: quick for a page
 * when many rows match, but to count them it asks for the parents of every carrier,
 * a million times over. Here the database reads the children's rows once for each
 * mode and joins those of their parents.
 */
function cohortMatch(params: CohortSearchParams, ctx: CohortCarrierSqlContext): CohortMatch | null {
  const modes = params.inheritance_modes ?? []
  if (!modes.every(isTrioMode)) return null
  // SQLite finds the carriers of a tag as fast from the summary rows.
  if (modes.length === 0 && (!hasTags(params) || ctx.dialect === 'sqlite')) return null
  const conditions = flagPrefilters(params, ctx)
  const keys = SUMMARY_KEY.map((c) => `${c === 'genome_build' ? 'cc' : 'cv'}.${c}`).join(', ')
  const rows = (family: string, conditions: string[]): string =>
    `SELECT ${keys}
        FROM ${family}${carrierJoinSql(ctx).from}
        WHERE ${[carrierRowSql(CARRIER_ROW), ...conditions].join('\n          AND ')}`
  if (modes.length === 0) return { conditions, keys: rows('', carrierConditions(params, ctx)) }
  const members = ctx.table('analysis_group_members')
  const selects = singleRowModes(params, ctx).map(({ mode, condition }) => {
    // The children of families that can match, first: OFFSET 0 makes PostgreSQL find them
    // on their own, instead of asking the same of each of their variants.
    const needsAffected = mode === 'autosomal_dominant' || mode === 'x_dominant'
    const children = `(SELECT fam.* FROM ${members} fam WHERE ${childSql(params)}${
      needsAffected
        ? ` AND EXISTS (SELECT 1 FROM ${members} agm WHERE agm.group_id = fam.group_id
              AND agm.case_id <> fam.case_id AND agm.affected_status = 'affected')`
        : ''
    }${ctx.dialect === 'postgres' ? ' OFFSET 0' : ''}) fam CROSS JOIN `
    return rows(children, [
      'fam.case_id = cv.case_id',
      ...carrierConditions(params, ctx),
      condition
    ])
  })
  if (modes.includes('compound_het')) {
    const hetRows = qualifyingRowsSql(params, ctx, true)
    const join = familyJoin(ctx.dialect)
    selects.push(compoundHetPairIdsOfFamiliesSql(trioContext(ctx), hetRows, join, SUMMARY_KEY))
  }
  return { conditions, keys: selects.join('\n      UNION ALL\n      ') }
}

export interface CohortCarrierWhere {
  conditions: string[]
  /** All matches are at hand, whatever the page: they can be counted with it. */
  fromCarriers: boolean
  /**
   * What to count instead of the summary rows, when no condition but these carrier
   * filters applies: every carrier has a summary row, so there is none to look up.
   */
  matches: string | null
}

/**
 * WHERE conditions on `cvs` for the carrier filters, found as `lookup` says where it
 * can be. `filtered`: other conditions apply to `cvs` as well. Add them last.
 */
export function cohortCarrierWhere(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext,
  lookup: CarrierLookup,
  filtered: boolean
): CohortCarrierWhere {
  const match = lookup === 'carriers' ? cohortMatch(params, ctx) : null
  if (match === null) {
    const conditions = cohortCarrierConditions(params, ctx)
    return { conditions, fromCarriers: false, matches: null }
  }
  // DISTINCT keeps PostgreSQL from merging the two queries: expecting next to no match,
  // it would look for one of each summary row in turn.
  const keys = `SELECT DISTINCT * FROM (${match.keys}) k`
  // The unary plus: see inListSql.
  const row = SUMMARY_KEY.map((c) => `${ctx.dialect === 'sqlite' ? '+' : ''}cvs.${c}`).join(', ')
  return {
    conditions: [...match.conditions, `(${row}) IN (${keys})`],
    fromCarriers: true,
    matches: filtered || match.conditions.length > 0 ? null : `(${keys}) d`
  }
}
