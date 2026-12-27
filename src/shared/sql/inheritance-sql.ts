/**
 * SQL of the inheritance predicates that both backends must read the same
 * way. None of them judges a family while a member it reads is not completely
 * imported ({@link membersReadySql}). Table names and parameter placeholders come from the caller; the
 * genotype classes come from ./genotype-dosage.ts.
 */
import { chrRankSql, chromosomeRank, type SqlDialect } from './chromosome-order'
import {
  ALT_GT_SQL,
  gtCallRankSql,
  HEMI_GT_SQL,
  HET_GT_SQL,
  HET_OR_HEMI_GT_SQL,
  HOM_GT_SQL,
  notReferenceGtSql
} from './genotype-dosage'
import { INDEXED_PREFIX_CHARS, indexedPrefixSql } from './indexed-text'
import { PAR_REGIONS } from '../utils/par-regions'

/** One variant, however many rows (transcripts, duplicates) a case stores for it. */
export function variantIdentitySql(alias: string): string {
  return `${alias}.chr || ':' || CAST(${alias}.pos AS TEXT) || ':' || ${alias}.ref || ':' || ${alias}.alt`
}

/** Columns a qualifying-rows subquery must expose to compound-het helpers. */
export const QUALIFYING_ROW_COLUMNS = [
  'id',
  'case_id',
  'gene_symbol',
  'gt_num',
  'chr',
  'pos',
  'ref',
  'alt'
] as const

/**
 * Row `row` is het and its gene has at least two distinct het variants among
 * `qualifyingRows`: a derived table (QUALIFYING_ROW_COLUMNS) of the case rows
 * that pass every other active filter (issue #579). Counting the whole case
 * instead let two common SNPs qualify any gene. Same idea as the evidence
 * shortlist, which counts het alleles among the gated candidates only.
 */
export function candidateCompoundHetSql(
  row: string,
  qualifyingRows: string,
  dialect: SqlDialect = 'sqlite'
): string {
  const identity = variantIdentitySql('qv')
  const isHet = `${row}.gt_num IN ${HET_GT_SQL}`
  const hetRows = `${qualifyingRows} qv
            WHERE qv.gt_num IN ${HET_GT_SQL} AND qv.gene_symbol IS NOT NULL`
  if (dialect === 'sqlite') {
    return `(${isHet} AND ${row}.gene_symbol IN (
            SELECT qv.gene_symbol FROM ${hetRows}
            GROUP BY qv.gene_symbol
            HAVING COUNT(DISTINCT ${identity}) >= 2
          ))`
  }
  // PostgreSQL indexes a gene's prefix and has statistics for it, so the rows are
  // grouped and joined by that alone. Genes that fill the prefix may share it:
  // those are counted again by their whole text.
  const prefix = (alias: string): string => indexedPrefixSql(`${alias}.gene_symbol COLLATE "C"`)
  // "At least two distinct" as "the least differs from the greatest": unlike
  // COUNT(DISTINCT), that needs no sort of every het row (measured: 72k rows 195 -> 109 ms).
  const isPair = (text: string): string =>
    `MIN((${text}) COLLATE "C") <> MAX((${text}) COLLATE "C")`
  const fills = `FILTER (WHERE length(qv.gene_symbol) >= ${INDEXED_PREFIX_CHARS})`
  return `(${isHet} AND EXISTS (
            SELECT 1 FROM (
              SELECT ${prefix('qv')} AS prefix,
                CASE WHEN length(${prefix('qv')}) >= ${INDEXED_PREFIX_CHARS} THEN ARRAY(
                  SELECT l.gene FROM unnest(
                    array_agg(qv.gene_symbol) ${fills}, array_agg(${identity}) ${fills}
                  ) AS l(gene, identity)
                  GROUP BY l.gene HAVING ${isPair('l.identity')}
                ) END AS long_genes
              FROM ${hetRows}
              GROUP BY ${prefix('qv')}
              HAVING ${isPair(identity)}
            ) hit
            WHERE hit.prefix = ${prefix(row)}
              AND (length(${row}.gene_symbol) < ${INDEXED_PREFIX_CHARS}
                OR ${row}.gene_symbol = ANY (hit.long_genes))
          ))`
}

/**
 * The cases and genes with a candidate compound het, for the rows of many cases:
 * {@link candidateCompoundHetSql} asked of each case alone. `hetRows` are het rows
 * with a gene. MIN and MAX tell two variants apart without the sort of a DISTINCT.
 */
export function candidateCompoundHetGenesSql(hetRows: string): string {
  const differs = ['pos', 'chr', 'ref', 'alt'].map((c) => `MIN(qv.${c}) <> MAX(qv.${c})`)
  return `SELECT qv.case_id, qv.gene_symbol FROM ${hetRows} qv
            GROUP BY qv.case_id, qv.gene_symbol
            HAVING ${differs.join(' OR ')}`
}

export interface TrioSqlContext {
  /** The variants, analysis_group_members, cases and case_metadata tables, quoted as the backend needs. */
  variants: string
  members: string
  cases: string
  caseMetadata: string
  /** Placeholders (or markers the caller binds) for the proband case and the group. */
  caseParam: string
  groupParam: string
}

export interface DeNovoQualityThresholds {
  minGq?: string
  minDp?: string
  minProbandAb?: string
  maxParentAb?: string
}

const PARENTS = "agm.role IN ('father', 'mother')"
const othersOfKnownStatus = (row: string): string =>
  `agm.case_id <> ${row}.case_id AND agm.affected_status IN ('affected', 'unaffected')`

/**
 * Every member `agm` of the group that a mode reads (`read`) has a case whose import
 * is complete. While one is imported, or after its import has failed, its rows are
 * missing or only some of them are there: a variant it carries would pass as absent.
 */
export function membersReadySql(
  ctx: Pick<TrioSqlContext, 'members' | 'cases' | 'groupParam'>,
  read: string = PARENTS
): string {
  return `NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam} AND ${read}
              AND NOT EXISTS (
                SELECT 1 FROM ${ctx.cases} rc
                WHERE rc.id = agm.case_id AND rc.import_status = 'ready'
              )
          )`
}

/** The members of all groups that {@link membersReadySql} withholds some mode for. */
export function unfinishedMembersSql(members: string, allCases: string): string {
  return `SELECT agm.group_id, agm.role, c.name AS case_name
    FROM ${members} agm JOIN ${allCases} c ON c.id = agm.case_id
    WHERE c.import_status <> 'ready'
      AND (${PARENTS} OR agm.affected_status IN ('affected', 'unaffected'))
    ORDER BY agm.group_id, agm.role, agm.case_id`
}

export type UnfinishedMemberRow = { group_id: unknown; role: string; case_name: string }

/** Adds `unfinished_members` to the groups that have any. */
export function withUnfinishedMembers<T extends { id: number }>(
  groups: T[],
  rows: readonly UnfinishedMemberRow[]
): Array<T & { unfinished_members?: Array<{ role: string; case_name: string }> }> {
  return groups.map((group) => {
    const unfinished = rows
      .filter((row) => Number(row.group_id) === group.id)
      .map(({ role, case_name }) => ({ role, case_name }))
    return unfinished.length > 0 ? { ...group, unfinished_members: unfinished } : group
  })
}

/** Ranks of X, Y and MT in {@link chrRankSql}: every spelling, with or without `chr`. */
const NON_AUTOSOME_RANKS = ['X', 'Y', 'MT'].map(chromosomeRank).join(', ')

function memberRankSql(ctx: TrioSqlContext, row: string): string {
  // One digit per row, so MAX needs no collation and the text is the same on both backends.
  return `(
              SELECT MAX(${gtCallRankSql('par.gt_num')}) FROM ${ctx.variants} par
              WHERE par.case_id = agm.case_id
                AND par.chr = ${row}.chr AND par.pos = ${row}.pos
                AND par.ref = ${row}.ref AND par.alt = ${row}.alt
            )`
}

function parXExclusionSql(row: string, regions: readonly { start: number; end: number }[]): string {
  return `NOT (${regions.map((r) => `${row}.pos BETWEEN ${r.start} AND ${r.end}`).join(' OR ')})`
}

/** Row `row` is on chrX outside the genome build's pseudoautosomal regions (PAR1/PAR2). */
export function nonParXSql(row: string, cases: string): string {
  const buildSql = `(SELECT c.genome_build FROM ${cases} c WHERE c.id = ${row}.case_id)`
  return `(${row}.chr IN ('X', 'chrX') AND CASE WHEN ${buildSql} = 'GRCh37' THEN ${parXExclusionSql(row, PAR_REGIONS.GRCh37.X)} WHEN ${buildSql} = 'T2T-CHM13' THEN ${parXExclusionSql(row, PAR_REGIONS['T2T-CHM13'].X)} ELSE ${parXExclusionSql(row, PAR_REGIONS.GRCh38.X)} END)`
}

/** The group has a member with the `role` of a parent. */
function hasParentSql(ctx: TrioSqlContext, role: 'father' | 'mother'): string {
  return `EXISTS (
              SELECT 1 FROM ${ctx.members} agm
              WHERE agm.group_id = ${ctx.groupParam} AND agm.role = '${role}'
            )`
}

/**
 * One copy in the proband; neither parent has a row there other than an
 * explicit reference call (or a row that fails quality thresholds, #626).
 * Matches no row unless the group has a father and a mother: without one of
 * them an inherited variant cannot be told from a de novo one.
 *
 * The parents' rows are read once for the whole case. With `perRow` they are
 * looked up for each row instead: for rows of many cases, whose case and group
 * are columns of an outer query. It names the join: SQLite keeps the order of a
 * CROSS JOIN, so it finds the parent first and then its one row. PostgreSQL can
 * join the parents' rows at once, as long as no `ON` names a column of `row`.
 */
export function deNovoSql(
  ctx: TrioSqlContext,
  row: string,
  thresholds?: DeNovoQualityThresholds,
  perRow?: 'JOIN' | 'CROSS JOIN'
): string {
  const probandQuality: string[] = []
  if (thresholds?.minGq !== undefined) {
    probandQuality.push(`AND (${row}.gq IS NULL OR ${row}.gq >= ${thresholds.minGq})`)
  }
  if (thresholds?.minDp !== undefined) {
    probandQuality.push(`AND (${row}.dp IS NULL OR ${row}.dp >= ${thresholds.minDp})`)
  }
  if (thresholds?.minProbandAb !== undefined) {
    probandQuality.push(`AND (${row}.ab IS NULL OR ${row}.ab >= ${thresholds.minProbandAb})`)
  }
  const probandQualitySql =
    probandQuality.length > 0 ? `\n            ${probandQuality.join('\n            ')}` : ''

  const parentQualityFail: string[] = []
  if (thresholds?.minGq !== undefined) {
    parentQualityFail.push(` OR (f.gq IS NOT NULL AND f.gq < ${thresholds.minGq})`)
  }
  if (thresholds?.minDp !== undefined) {
    parentQualityFail.push(` OR (f.dp IS NOT NULL AND f.dp < ${thresholds.minDp})`)
  }
  if (thresholds?.maxParentAb !== undefined) {
    parentQualityFail.push(` OR (f.ab IS NOT NULL AND f.ab > ${thresholds.maxParentAb})`)
  }
  const parentWithholdSql =
    parentQualityFail.length > 0
      ? `(${notReferenceGtSql('f.gt_num')}${parentQualityFail.join('')})`
      : notReferenceGtSql('f.gt_num')

  const notInParent = (role: 'father' | 'mother', agm: string): string => `AND ${row}.id NOT IN (
              SELECT p.id FROM ${ctx.variants} p
              INNER JOIN ${ctx.members} ${agm}
                ON ${agm}.group_id = ${ctx.groupParam} AND ${agm}.role = '${role}'
              INNER JOIN ${ctx.variants} f
                ON f.case_id = ${agm}.case_id
                AND f.chr = p.chr AND f.pos = p.pos AND f.ref = p.ref AND f.alt = p.alt
                AND ${parentWithholdSql}
              WHERE p.case_id = ${ctx.caseParam}
            )`
  const withheldByParentSql =
    perRow !== undefined
      ? `AND NOT EXISTS (
              SELECT 1 FROM ${ctx.members} agm
              ${perRow} ${ctx.variants} f ON f.case_id = agm.case_id
              WHERE agm.group_id = ${ctx.groupParam} AND agm.role IN ('father', 'mother')
                AND f.chr = ${row}.chr AND f.pos = ${row}.pos
                AND f.ref = ${row}.ref AND f.alt = ${row}.alt
                AND ${parentWithholdSql}
            )`
      : `${notInParent('father', 'agm_f')}
            ${notInParent('mother', 'agm_m')}`

  // A male chrX call written diploid (1/1) is one copy too.
  return `(
            (${row}.gt_num IN ${HET_OR_HEMI_GT_SQL} OR ${xHemizygousSql(row, ctx.caseMetadata, true)})${probandQualitySql}
            AND ${hasParentSql(ctx, 'father')}
            AND ${hasParentSql(ctx, 'mother')}
            AND ${membersReadySql(ctx)}
            ${withheldByParentSql}
          )`
}

/** Row `row` is on an autosome or within a pseudoautosomal region (PAR1/PAR2) of chrX. */
function autosomalOrParXSql(row: string, cases: string): string {
  return `(${chrRankSql(`${row}.chr`)} NOT IN (${NON_AUTOSOME_RANKS}) OR (${row}.chr IN ('X', 'chrX') AND NOT ${nonParXSql(row, cases)}))`
}

/**
 * Row `row` is an autosomal (or PAR chrX) homozygous call of the proband and
 * every parent of the group is a het carrier of it (issue #518).
 *
 * Each parent is read once, by its resolved call (the highest dosage of its
 * rows, as everywhere: gtCallKeySql). Het passes. Reference, homozygous or
 * haploid fails, and so does a parent without a row, which is read as
 * reference. A parent with only uncalled genotypes passes, so that a parental
 * dropout does not hide a candidate. A group without a parent does not constrain.
 */
export function autosomalRecessiveSql(ctx: TrioSqlContext, row: string): string {
  const parentRank = memberRankSql(ctx, row)
  return `(
          ${row}.gt_num IN ${HOM_GT_SQL}
          AND ${row}.case_id = ${ctx.caseParam}
          AND ${autosomalOrParXSql(row, ctx.cases ?? 'cases')}
          AND ${membersReadySql(ctx)}
          AND NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam} AND agm.role IN ('father', 'mother')
              AND COALESCE(${parentRank}, '1') NOT IN ('3', '0')
          )
        )`
}

/**
 * Autosomal dominant (#627): autosomal (or pseudoautosomal chrX) het in the
 * proband, at least one other affected group member exists, every other
 * affected group member carries the variant, and every unaffected group member
 * is reference/uncalled.
 */
export function autosomalDominantSql(ctx: TrioSqlContext, row: string): string {
  const memberRank = memberRankSql(ctx, row)
  return `(
          ${row}.gt_num IN ${HET_GT_SQL}
          AND ${row}.case_id = ${ctx.caseParam}
          AND ${autosomalOrParXSql(row, ctx.cases ?? 'cases')}
          AND ${membersReadySql(ctx, othersOfKnownStatus(row))}
          AND EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam}
              AND agm.case_id <> ${row}.case_id
              AND agm.affected_status = 'affected'
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam}
              AND agm.case_id <> ${row}.case_id
              AND agm.affected_status = 'affected'
              AND COALESCE(${memberRank}, '1') = '1'
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam}
              AND agm.case_id <> ${row}.case_id
              AND agm.affected_status = 'unaffected'
              AND COALESCE(${memberRank}, '1') NOT IN ('1', '0')
          )
        )`
}

/**
 * X-linked recessive (#627): non-PAR chrX, hemizygous (`1`) or homozygous
 * (`1/1`) in the proband, mother (if in group) is het carrier, and unaffected
 * father (if in group) is reference/uncalled.
 */
export function xRecessiveSql(ctx: TrioSqlContext, row: string): string {
  const memberRank = memberRankSql(ctx, row)
  return `(
          ${nonParXSql(row, ctx.cases)}
          AND ${row}.case_id = ${ctx.caseParam}
          AND (${row}.gt_num IN ${HEMI_GT_SQL} OR ${row}.gt_num IN ${HOM_GT_SQL})
          AND ${membersReadySql(ctx, "(agm.role = 'mother' OR (agm.role = 'father' AND agm.affected_status = 'unaffected'))")}
          AND NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam} AND agm.role = 'mother'
              AND COALESCE(${memberRank}, '1') NOT IN ('3', '0')
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam} AND agm.role = 'father'
              AND agm.affected_status = 'unaffected'
              AND COALESCE(${memberRank}, '1') NOT IN ('1', '0')
          )
        )`
}

/**
 * X-linked dominant (#627): non-PAR chrX, het or male hemizygous in the
 * proband, at least one other affected group member exists, every other
 * affected group member carries the variant, and every unaffected group member
 * is reference/uncalled.
 */
export function xDominantSql(ctx: TrioSqlContext, row: string): string {
  const memberRank = memberRankSql(ctx, row)
  return `(
          ${nonParXSql(row, ctx.cases)}
          AND ${row}.case_id = ${ctx.caseParam}
          AND (${row}.gt_num IN ${HET_GT_SQL} OR ${xHemizygousSql(row, ctx.caseMetadata, true)})
          AND ${membersReadySql(ctx, othersOfKnownStatus(row))}
          AND EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam}
              AND agm.case_id <> ${row}.case_id
              AND agm.affected_status = 'affected'
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam}
              AND agm.case_id <> ${row}.case_id
              AND agm.affected_status = 'affected'
              AND COALESCE(${memberRank}, '1') = '1'
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${ctx.members} agm
            WHERE agm.group_id = ${ctx.groupParam}
              AND agm.case_id <> ${row}.case_id
              AND agm.affected_status = 'unaffected'
              AND COALESCE(${memberRank}, '1') NOT IN ('1', '0')
          )
        )`
}

/**
 * Row `row` is a hemizygous chrX call: haploid, or `1/1` from a caller that
 * wrote it diploid — unless the case is recorded as female, whose `1/1` is
 * homozygous. Pseudoautosomal regions are not told apart. With `maleOnly`, a
 * `1/1` counts only for a case recorded as male (de novo: one copy must be sure).
 */
export function xHemizygousSql(row: string, caseMetadata: string, maleOnly = false): string {
  return `(${row}.chr IN ('X', 'chrX') AND (
          ${row}.gt_num IN ${HEMI_GT_SQL}
          OR (${row}.gt_num IN ${HOM_GT_SQL} AND ${maleOnly ? '' : 'NOT '}EXISTS (
            SELECT 1 FROM ${caseMetadata} cm
            WHERE cm.case_id = ${row}.case_id AND cm.sex = '${maleOnly ? 'male' : 'female'}'
          ))
        ))`
}

/**
 * Ids of the proband's het variants that form a compound-het pair inherited
 * from opposite parents.
 *
 * A variant has an origin when one parent carries it and the other parent has
 * no row there except an explicit reference call. A variant both parents
 * carry, one neither carries, or one with an uncalled parent has none: its
 * phase is not established. A gene qualifies when it has a paternal and a
 * maternal variant, and only those variants are returned — never the gene's
 * other het rows. Two rows of one variant share one origin, so they never
 * pair with each other.
 *
 * Not established: a parent without a row is read as a non-carrier (reference
 * and uncovered sites are not stored), and a de novo variant in trans with an
 * inherited one is not found.
 */
export function compoundHetPairIdsSql(
  ctx: TrioSqlContext,
  qualifyingRows: string,
  dialect: SqlDialect
): string {
  const sqlite = dialect === 'sqlite'
  const parents = `agm.group_id = ${ctx.groupParam} AND agm.role IN ('father', 'mother')`
  const hetRows = `SELECT p.* FROM ${qualifyingRows} p${
    sqlite ? '' : ' CROSS JOIN unnest((SELECT ARRAY[1])) several'
  }
          WHERE p.case_id = ${ctx.caseParam}
            AND p.gt_num IN ${HET_GT_SQL}
            AND p.gene_symbol IS NOT NULL
            AND ${membersReadySql(ctx)}`
  // SQLite looks up the rows of each parent. PostgreSQL reads them once, each query on its
  // own (OFFSET 0). Expecting a single variant of the proband, it would do so for each of
  // them, however many there are; from `unnest` it expects ten.
  const join = sqlite
    ? `(${hetRows}) p
        CROSS JOIN ${ctx.members} agm ON ${parents}
        CROSS JOIN ${ctx.variants} par ON par.case_id = agm.case_id AND ${sameLocusSql('par', 'p')}`
    : `(${hetRows} OFFSET 0) p
        JOIN (
          SELECT agm.role, v.* FROM ${ctx.members} agm CROSS JOIN LATERAL (
            SELECT v.chr, v.pos, v.ref, v.alt, v.gt_num FROM ${ctx.variants} v
            WHERE v.case_id = agm.case_id OFFSET 0
          ) v WHERE ${parents} OFFSET 0
        ) agm ON ${sameLocusSql('agm', 'p')}`
  return `SELECT o.id FROM (
      SELECT t.id, t.origin,
        MIN(t.origin) OVER (PARTITION BY t.gene_symbol) AS first_origin,
        MAX(t.origin) OVER (PARTITION BY t.gene_symbol) AS last_origin
      FROM (
        SELECT p.id, p.gene_symbol, ${originSql(sqlite ? 'par' : 'agm')} AS origin
        FROM ${join}
        GROUP BY p.id, p.gene_symbol
      ) t
      WHERE t.origin IS NOT NULL
    ) o
    WHERE o.first_origin <> o.last_origin`
}

const sameLocusSql = (a: string, b: string): string =>
  `${a}.chr = ${b}.chr AND ${a}.pos = ${b}.pos AND ${a}.ref = ${b}.ref AND ${a}.alt = ${b}.alt`

/** From which parent a variant is, over the rows `par` that the parents `agm` have there. */
function originSql(par = 'par'): string {
  const any = (role: 'father' | 'mother', condition: string): string =>
    `MAX(CASE WHEN agm.role = '${role}' AND ${condition} THEN 1 ELSE 0 END)`
  const from = (role: 'father' | 'mother', other: 'father' | 'mother'): string =>
    `WHEN ${any(role, `${par}.gt_num IN ${ALT_GT_SQL}`)} = 1
              AND ${any(other, notReferenceGtSql(`${par}.gt_num`))} = 0 THEN '${role}'`
  return `CASE ${from('father', 'mother')}
            ${from('mother', 'father')} END`
}

/**
 * {@link compoundHetPairIdsSql} for the rows of many cases. `hetRows` has them
 * with a gene, for families whose parents are ready ({@link membersReadySql}), once for each family (`group_id`) of their case, and a pair is
 * looked for within one case and one family. The parents' rows are joined, not
 * looked up one by one: there may be a million rows. `columns` are those of
 * `hetRows` to return.
 */
export function compoundHetPairIdsOfFamiliesSql(
  tables: Pick<TrioSqlContext, 'variants' | 'members'>,
  hetRows: string,
  join: 'JOIN' | 'CROSS JOIN',
  columns: readonly string[] = ['id']
): string {
  const of = (alias: string): string => columns.map((column) => `${alias}.${column}`).join(', ')
  const grouped = [...new Set(['id', 'case_id', 'group_id', 'gene_symbol', ...columns])]
    .map((column) => `p.${column}`)
    .join(', ')
  return `SELECT ${of('o')} FROM (
      SELECT ${of('t')},
        MIN(t.origin) OVER (PARTITION BY t.case_id, t.group_id, t.gene_symbol) AS first_origin,
        MAX(t.origin) OVER (PARTITION BY t.case_id, t.group_id, t.gene_symbol) AS last_origin
      FROM (
        SELECT ${grouped}, ${originSql()} AS origin
        FROM ${hetRows} p
        ${join} ${tables.members} agm
          ON agm.group_id = p.group_id AND agm.role IN ('father', 'mother')
        ${join} ${tables.variants} par
          ON par.case_id = agm.case_id
         AND ${sameLocusSql('par', 'p')}
        GROUP BY ${grouped}
      ) t
      WHERE t.origin IS NOT NULL
    ) o
    WHERE o.first_origin <> o.last_origin`
}
