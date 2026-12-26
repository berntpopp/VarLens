import { whereFunc, whereSeverity } from './severity-filter'
import { escapeLikePattern } from '../search/search-clause-emitter'
import { LONG_SPAN_BP, longSpanSql } from '../../../shared/genome/sequence-end'
import { contigQueryNames, intervalsForAllSpellings } from '../../../shared/utils/contig'
import { sql, type Kysely } from 'kysely'
import type { VarlensDatabase } from '../../../shared/types/database-schema'
import type { VariantFilter } from '../types'
import type { VariantQueryBuilder } from './query-types'
import { CASE_CARRIER_COUNT_SQL, CASE_CARRIER_FREQUENCY_SQL } from './base-query-and-joins'

/** Gene, consequence(s), func and ClinVar filters. */
export function applyAnnotationValueFilters(
  query: VariantQueryBuilder,
  filter: VariantFilter
): VariantQueryBuilder {
  return (
    query
      .$if(filter.gene_symbol !== undefined && filter.gene_symbol !== '', (qb) =>
        qb.where(
          sql<boolean>`variants.gene_symbol LIKE ${`%${escapeLikePattern(filter.gene_symbol!)}%`} ESCAPE '\\'`
        )
      )
      // consequence vs consequences — mutually exclusive
      .$if((filter.consequences?.length ?? 0) > 0, (qb) =>
        whereSeverity(qb, 'consequence', filter.consequences!)
      )
      .$if(
        (filter.consequences === undefined || filter.consequences.length === 0) &&
          filter.consequence !== undefined &&
          filter.consequence !== '',
        (qb) => qb.where('consequence', '=', filter.consequence!)
      )
      .$if((filter.funcs?.length ?? 0) > 0, (qb) => whereFunc(qb, filter.funcs!))
      .$if((filter.clinvars?.length ?? 0) > 0, (qb) =>
        whereSeverity(qb, 'clinvar', filter.clinvars!)
      )
  )
}

/** gnomAD AF / CADD range filters with NULL handling (unannotated rows pass). */
export function applyScoreRangeFilters(
  query: VariantQueryBuilder,
  filter: VariantFilter
): VariantQueryBuilder {
  return query
    .$if(filter.gnomad_af_max !== undefined, (qb) =>
      qb.where(({ or, eb }) =>
        or([eb('gnomad_af', 'is', null), eb('gnomad_af', '<=', filter.gnomad_af_max!)])
      )
    )
    .$if(filter.cadd_min !== undefined, (qb) =>
      qb.where(({ or, eb }) => or([eb('cadd', 'is', null), eb('cadd', '>=', filter.cadd_min!)]))
    )
}

/** Carrier-frequency filter (NULL-inclusive: a variant without a frequency passes; 0 = off). */
export function applyInternalAfFilter(
  query: VariantQueryBuilder,
  filter: VariantFilter
): VariantQueryBuilder {
  const max = filter.max_internal_af
  return query.$if(max !== undefined && max > 0, (qb) =>
    qb.where(
      // COALESCE keeps a row without a frequency (max > 0) and probes once.
      sql<boolean>`COALESCE(${sql.raw(CASE_CARRIER_FREQUENCY_SQL)}, 0) <= ${max!}`
    )
  )
}

/** Exact variant match (table-qualified to avoid ambiguity with LEFT JOIN). */
export function applyExactVariantMatch(
  query: VariantQueryBuilder,
  filter: VariantFilter
): VariantQueryBuilder {
  return query
    .$if(filter.chr != null && filter.chr !== '', (qb) =>
      qb.where('variants.chr', 'in', contigQueryNames(filter.chr!))
    )
    .$if(filter.pos != null, (qb) => qb.where('variants.pos', '=', filter.pos!))
    .$if(filter.ref != null && filter.ref !== '', (qb) =>
      qb.where('variants.ref', '=', filter.ref!)
    )
    .$if(filter.alt != null && filter.alt !== '', (qb) =>
      qb.where('variants.alt', '=', filter.alt!)
    )
}

/** Tag filter (OR across tag ids, scoped to the case). */
export function applyTagFilter(
  query: VariantQueryBuilder,
  kysely: Kysely<VarlensDatabase>,
  filter: VariantFilter
): VariantQueryBuilder {
  return query.$if((filter.tag_ids?.length ?? 0) > 0, (qb) =>
    qb.where(
      'id',
      'in',
      kysely
        .selectFrom('variant_tags')
        .select('variant_id')
        .where('case_id', '=', filter.case_id)
        .where('tag_id', 'in', filter.tag_ids!)
    )
  )
}

/** Interval count at which the panel filter switches to the temp table. */
export const PANEL_TEMP_TABLE_THRESHOLD = 50

/**
 * Panel genomic interval filter (overlap semantics):
 * `chr = c AND pos <= end AND COALESCE(end_pos, pos) >= start`.
 *
 * With `forceOrChain` (compiled queries, which cannot see a temp table) the
 * regions bind as one JSON parameter, whatever their number. Otherwise small
 * sets emit an OR chain — SQLite caps an expression tree at depth 1000, so it
 * throws beyond ~1000 regions (#491) — and large sets read the
 * `_panel_intervals` temp table, which `preparePanelIntervals` must have
 * populated first.
 */
export function applyPanelIntervalFilter(
  query: VariantQueryBuilder,
  filter: VariantFilter,
  forceOrChain: boolean | undefined
): VariantQueryBuilder {
  if (!filter.panel_intervals || filter.panel_intervals.length === 0) return query
  // Threshold on the requested regions, as preparePanelIntervals decides the temp table.
  const requested = filter.panel_intervals.length
  const panelIntervals = intervalsForAllSpellings(filter.panel_intervals)
  if (forceOrChain === true) {
    // Rows starting inside a region or shortly before: region-driven, one
    // two-sided index range each (seeking `pos <= end` alone walks the case's
    // chromosome per region). Long spans starting before one: no index holds
    // case_id and end_pos, so the case is read once and only they are tested.
    return query.where(
      sql<boolean>`variants.id IN (WITH iv(chr, s, e) AS MATERIALIZED (SELECT value ->> 'chr', value ->> 'start', value ->> 'end' FROM json_each(${JSON.stringify(panelIntervals)})) SELECT pv.id FROM iv CROSS JOIN variants pv WHERE pv.case_id = ${filter.case_id} AND pv.chr = iv.chr AND pv.pos BETWEEN iv.s - ${sql.raw(String(LONG_SPAN_BP))} AND iv.e AND COALESCE(pv.end_pos, pv.pos) >= iv.s UNION ALL SELECT pv.id FROM variants pv WHERE pv.case_id = ${filter.case_id} AND ${sql.raw(longSpanSql('pv.'))} AND EXISTS (SELECT 1 FROM iv WHERE iv.chr = pv.chr AND pv.end_pos >= iv.s AND pv.pos < iv.s))`
    )
  }
  if (requested < PANEL_TEMP_TABLE_THRESHOLD) {
    return query.where(({ or }) =>
      or(
        panelIntervals.map(
          (iv) =>
            sql<boolean>`(variants.chr = ${iv.chr} AND variants.pos <= ${iv.end} AND COALESCE(variants.end_pos, variants.pos) >= ${iv.start})`
        )
      )
    )
  }
  return query.where(
    sql<boolean>`EXISTS (SELECT 1 FROM _panel_intervals pi WHERE variants.chr = pi.chr AND variants.pos <= pi.end_pos AND COALESCE(variants.end_pos, variants.pos) >= pi.start_pos)`
  )
}

/** Carrier cap: keep a variant seen in at most K cases (no frequency row: kept). */
export function applyMaxCarriersFilter(
  query: VariantQueryBuilder,
  filter: VariantFilter
): VariantQueryBuilder {
  const max = filter.carrier_count_max
  return query.$if(max !== undefined && max >= 1, (qb) =>
    qb.where(sql<boolean>`COALESCE(${sql.raw(CASE_CARRIER_COUNT_SQL)}, 0) <= ${max!}`)
  )
}
