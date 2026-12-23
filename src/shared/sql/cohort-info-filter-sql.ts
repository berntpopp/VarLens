/**
 * SQL of the cohort view's `info.<KEY>` filters (#639) and of its "unreviewed
 * hot" filter, shared by SQLite and PostgreSQL.
 */
import { CLINVAR_CATEGORIES, IMPACT_RANK_BY_LEVEL } from '../config/severity.config'
import { infoFieldFilterSql, infoFieldKey } from '../filters/info-field-filter'
import type { ColumnFiltersParam } from '../types/column-filters'
import type { SqlDialect } from './chromosome-order'

const HOT_CLINVAR_RANKS = CLINVAR_CATEGORIES.filter(
  (c) =>
    c.id === 'pathogenic' || c.id === 'pathogenic_likely_pathogenic' || c.id === 'likely_pathogenic'
)
  .map((c) => c.rank)
  .join(', ')

export function cohortUnreviewedHotClause(
  cvsAlias: string,
  dialect: SqlDialect,
  schemaPrefix = ''
): string {
  const falseLit = dialect === 'sqlite' ? '0' : 'false'
  const readyClause =
    dialect === 'sqlite' ? " AND COALESCE(c.import_status, 'ready') = 'ready'" : ''
  return `((${cvsAlias}.impact_rank = ${IMPACT_RANK_BY_LEVEL.HIGH} OR ${cvsAlias}.consequence = 'HIGH' OR ${cvsAlias}.clinvar_rank IN (${HOT_CLINVAR_RANKS}) OR ${cvsAlias}.clinvar IN ('Pathogenic', 'Likely_pathogenic', 'Pathogenic/Likely_pathogenic')) AND ${cvsAlias}.acmg_best IS NULL AND COALESCE(${cvsAlias}.has_star, ${falseLit}) = ${falseLit} AND COALESCE(${cvsAlias}.has_comment, ${falseLit}) = ${falseLit} AND NOT EXISTS (SELECT 1 FROM ${schemaPrefix}variant_tags vt JOIN ${schemaPrefix}variants v ON v.id = vt.variant_id JOIN ${schemaPrefix}cases c ON c.id = vt.case_id WHERE v.chr = ${cvsAlias}.chr AND v.pos = ${cvsAlias}.pos AND v.ref = ${cvsAlias}.ref AND v.alt = ${cvsAlias}.alt AND COALESCE(v.variant_type, 'snv') = ${cvsAlias}.variant_type AND COALESCE(c.genome_build, 'GRCh38') = ${cvsAlias}.genome_build${readyClause}))`
}

/** `info.<KEY>` filters as conditions on the INFO of carrier row `row` (cohort-carrier-filter-sql.ts). */
export function carrierInfoConditions(
  columnFilters: ColumnFiltersParam | undefined,
  row: string,
  dialect: SqlDialect,
  bind: (value: string | number) => string
): string[] {
  if (columnFilters === undefined) return []
  const conditions: string[] = []
  for (const [col, filter] of Object.entries(columnFilters)) {
    const key = infoFieldKey(col)
    if (key === null || filter === undefined) continue
    const infoJson = `${row}.info_json`
    const predicate = infoFieldFilterSql(key, filter, { dialect, infoJson, bind })
    if (predicate === null) continue
    const notNullGuard = filter.operator !== 'is_null' ? `${infoJson} IS NOT NULL AND ` : ''
    conditions.push(`(${notNullGuard}(${predicate}))`)
  }
  return conditions
}
