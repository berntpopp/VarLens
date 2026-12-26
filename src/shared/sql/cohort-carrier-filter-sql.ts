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
import { infoFieldKey } from '../filters/info-field-filter'
import { isTrioMode } from '../types/inheritance'
import type { SqlDialect } from './chromosome-order'
import {
  CARRIER_ROW,
  carrierConditions,
  carrierJoinSql,
  flagPrefilters,
  hasTags,
  rowPrefilters,
  type CohortCarrierSqlContext
} from './cohort-carrier-conditions-sql'
import {
  compoundHetModes,
  compoundHetSummaryIdsSql,
  summaryIdSql,
  type CompoundHetMode,
  type CompoundHetSearch
} from './compound-het-index-sql'
import {
  asksCarrierAnnotation,
  asksCarrierField,
  inJsonListSql,
  inWindowGenesSql,
  type CompoundHetWindow
} from './compound-het-window-sql'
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

export { CARRIER_ROW, type CohortCarrierSqlContext }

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
 * An INFO filter on the small variants, and nothing else that keeps few of them. SQLite then
 * starts at the summary all the same, and looks up the carriers of each row: a million times
 * for nothing, when the INFO of few of them matches.
 */
export function asksInfoOfAll(params: CohortSearchParams): boolean {
  const filters = Object.keys(params.column_filters ?? {})
  return (
    ['snv', '', undefined].includes(params.variant_type) &&
    filters.length > 0 &&
    filters.every((key) => infoFieldKey(key) !== null) &&
    !asksCarrierAnnotation(params) &&
    buildAndTypeConditions({ ...params, column_filters: undefined }, () => '') !== null
  )
}

/**
 * The carrier rows that pass every other filter: where the variants of a
 * compound het must come from. `families` repeats a row
 * for each of its families; `index` adds the id of its summary row.
 */
function qualifyingRowsSql(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext,
  wanted: 'cases' | 'families' | 'index',
  condition?: string
): string {
  const family =
    wanted === 'families'
      ? `
        JOIN ${ctx.table('analysis_group_members')} fam
          ON fam.case_id = cv.case_id AND ${childSql(params)}
         AND ${membersReadySql(trioContext(ctx))}`
      : ''
  const startsAtCarriers =
    ctx.dialect === 'sqlite' && wanted === 'index' && asksInfoOfAll(params) && !windowOf(ctx)
  const then = startsAtCarriers ? 'CROSS JOIN' : 'JOIN'
  // Without a `condition` on the case, nearly every row is read: in the order of the table.
  const inTableOrder = startsAtCarriers && condition === undefined
  const { from, on } = carrierJoinSql(ctx, inTableOrder ? ' NOT INDEXED' : '')
  const columns = QUALIFYING_ROW_COLUMNS.map((column) => `cv.${column}`)
  if (wanted === 'families') columns.push('fam.group_id', 'cv.variant_type', 'cc.genome_build')
  if (wanted === 'index') columns.push('cvs.summary_id')
  const buildAndType = wanted === 'index' ? null : buildAndTypeConditions(params, ctx.bind)
  let summaryJoin = ''
  if (buildAndType === null) {
    const summary = ctx.summaryRows()
    const summaryConditions = [...summary.conditions, ...rowPrefilters(params, ctx)]
    if (wanted === 'index') summaryConditions.push('1 = 1')
    if (summaryConditions.length > 0) {
      summaryJoin = `
        ${then} (SELECT cvs.*, ${summaryIdSql('cvs', ctx.dialect)} AS summary_id
              FROM ${summary.from} WHERE ${summaryConditions.join(' AND ')}) cvs
          ON ${on}`
    }
  }
  const genes = wanted === 'index' ? windowOf(ctx)?.genes : undefined
  const rows = `SELECT ${columns.join(', ')}
        FROM ${from}${family}${summaryJoin}`
  const conditions = [
    `cv.gt_num IN ${HET_GT_SQL}`,
    'cv.gene_symbol IS NOT NULL',
    ...(condition !== undefined ? [condition] : []),
    ...(genes !== undefined
      ? [inWindowGenesSql(ctx.bind(JSON.stringify(genes)), ctx.dialect)]
      : []),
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
    const genes = candidateCompoundHetGenesSql(qualifyingRowsSql(params, ctx, 'cases'))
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
    const rows = qualifyingRowsSql(params, ctx, 'families')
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
  dialect: SqlDialect,
  indexed = false
): CarrierLookup {
  const modes = inheritance_modes ?? []
  const atOnce = [
    ...SPARSE_MODES,
    ...(dialect === 'postgres' || indexed ? ['compound_het'] : []),
    ...(indexed ? ['candidate_compound_het'] : [])
  ]
  return modes.length > 0 && modes.every((mode) => atOnce.includes(mode)) ? 'carriers' : 'summary'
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
    const hetRows = qualifyingRowsSql(params, ctx, 'families')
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
  /** `WITH` for the whole statement, or empty; PostgreSQL only. */
  with?: string
  /** For `step: 'sample'`, instead of conditions (windowSampleSql). */
  sample?: string
}

const windowOf = ({ compoundHet }: CohortCarrierSqlContext): CompoundHetWindow | undefined =>
  typeof compoundHet?.step === 'object' ? compoundHet.step : undefined

/** The het carriers of the summary rows `cvs`, and whether each passes the filters on it. */
function carrierSampleSql(params: CohortSearchParams, ctx: CohortCarrierSqlContext): string {
  const { from, on } = carrierJoinSql(ctx)
  const hets = `${on} AND cv.gt_num IN ${HET_GT_SQL}`
  // None for a filter without a value.
  const hit = carrierConditions(params, ctx).join(' AND ') || '1 = 1'
  // OFFSET 0: PostgreSQL would read every carrier rather than those of a hundred rows.
  return ctx.dialect === 'postgres'
    ? `JOIN LATERAL (
        SELECT CASE WHEN ${hit} THEN 1 END AS hit FROM ${from} WHERE ${hets} OFFSET 0
      ) h ON true`
    : `JOIN (${from}) ON ${hets} LEFT JOIN (SELECT 1 AS hit) h ON ${hit}`
}

/** The ids of the summary rows that `paired` match, from the compound-het index. */
function compoundHetIdsSql(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext,
  paired: readonly CompoundHetMode[],
  ctes: string[]
): string {
  const asksCarrier =
    ctx.compoundHet?.step !== 'window' &&
    (asksCarrierField(params) || asksCarrierAnnotation(params))
  const search: CompoundHetSearch = {
    ...ctx,
    twins: ctx.compoundHet?.twins === true,
    group: params.analysis_group_id != null ? numberSql(params.analysis_group_id) : undefined,
    carrierRows: asksCarrier
      ? (condition) => qualifyingRowsSql(params, ctx, 'index', condition)
      : undefined,
    carrierAlone: asksInfoOfAll(params),
    ctes: ctx.dialect === 'postgres' ? ctes : undefined
  }
  return compoundHetSummaryIdsSql(search, paired)
}

/** {@link cohortCarrierWhere} with the modes `paired` from the index, and any others as without it. */
function indexedCompoundHetWhere(
  params: CohortSearchParams,
  ctx: CohortCarrierSqlContext,
  lookup: CarrierLookup,
  paired: readonly CompoundHetMode[]
): CohortCarrierWhere {
  const id = summaryIdSql('cvs', ctx.dialect)
  const others = (params.inheritance_modes ?? []).filter((mode) => !paired.includes(mode as never))
  const rest =
    others.length === 0
      ? null
      : cohortCarrierWhere({ ...params, inheritance_modes: others }, ctx, lookup, true)
  const ctes: string[] = []
  const window = windowOf(ctx)
  const inWindow =
    window === undefined
      ? []
      : [inJsonListSql(id, ctx.bind(JSON.stringify(window.ids)), ctx.dialect, 'bigint')]
  let ids = compoundHetIdsSql(params, ctx, paired, ctes)
  const found = (condition: string, fromCarriers: boolean): CohortCarrierWhere => ({
    conditions: [...inWindow, condition],
    fromCarriers,
    matches: null,
    with: ctes.length > 0 ? `WITH ${ctes.join(', ')}` : ''
  })
  if (rest === null) return found(`${id} IN (${ids})`, true)
  const restSql = rest.conditions.join(' AND ')
  if (rest.fromCarriers) {
    const summary = ctx.table('cohort_variant_summary')
    ids = `SELECT ${id} FROM ${summary} cvs WHERE ${restSql}
        UNION ALL ${ids}`
    return found(`${id} IN (${ids})`, true)
  }
  // A walk over the summary: each row looks itself up in one list (see inListSql).
  const listed =
    ctx.dialect === 'sqlite'
      ? `+${id} IN (${ids})`
      : `(${id} IN (SELECT unnest(l.ids) FROM (SELECT array_agg(i.summary_id) AS ids FROM (${ids}) i) l)) IS TRUE`
  return found(`((${restSql}) OR ${listed})`, false)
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
  const paired = ctx.compoundHet != null ? compoundHetModes(params.inheritance_modes) : []
  if (ctx.compoundHet?.step === 'sample') {
    const sample = carrierSampleSql(params, ctx)
    return { conditions: [], fromCarriers: true, matches: null, sample }
  }
  if (paired.length > 0) return indexedCompoundHetWhere(params, ctx, lookup, paired)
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
