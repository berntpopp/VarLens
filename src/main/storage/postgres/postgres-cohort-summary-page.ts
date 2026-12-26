/**
 * Materialised cohort summary page read (count + page) for PostgreSQL, with
 * keyset paging for the default `carrier_count DESC` sort.
 *
 * Extracted from PostgresCohortRepository. When the order is the keyset order
 * (see src/shared/sql/cohort-keyset.ts, index `idx_cvs_carrier_keyset`,
 * migration 0020) and the request carries a valid cursor, the page query adds
 * the row-value seek and drops OFFSET; a full page returns `next_cursor`.
 * Every other sort keeps the OFFSET query unchanged.
 */
import type { Pool } from 'pg'

import { cohortPageLookup } from '../../../shared/sql/cohort-carrier-filter-sql'
import {
  compoundHetWindowSize,
  windowFillsPage,
  windowGenesSql,
  windowSampleSql,
  withoutCarrierFields,
  type CompoundHetIndexRead,
  type CompoundHetWindow
} from '../../../shared/sql/compound-het-window-sql'
import { COHORT_KEYSET_FIELDS, cohortKeysetPredicate } from '../../../shared/sql/cohort-keyset'
import type {
  CohortPaginatedResult,
  CohortSearchParams,
  CohortVariant
} from '../../../shared/types/cohort'
import { cohortKeysetScope, decodeCohortCursor, encodeCohortCursor } from '../cohort-keyset-cursor'
import { runNamedDynamic } from './named-query'
import {
  buildSummaryCountSql,
  buildSummaryPageSql,
  buildSummaryQueryParts,
  type SummaryQueryParts
} from './postgres-cohort-summary-query'
import { summaryBuildTotalsJoin } from './postgres-carrier-frequency-sql'

/**
 * A search first looks at so many rows in keyset order. A page found in full
 * there is the page, however frequent the planner believes the text to be
 * (the case view does the same, postgres-search-page.ts).
 */
const SEARCH_WINDOW = 5_000

export interface SummaryPageContext {
  pool: Pick<Pool, 'query'>
  schema: string
  /** Schema-qualified `cohort_variant_summary`. */
  table: string
  /** Schema-qualifies a table name (the frequency denominator reads `cases`). */
  tbl: (table: string) => string
  /** Cached denominators (postgres-carrier-totals.ts); computed in the query when absent. */
  carrierTotals?: string
  /** Read in the same snapshot as the page (compound-het-index-job.ts). */
  compoundHet: CompoundHetIndexRead | null
  toVariant: (row: Record<string, unknown>) => CohortVariant
}

function toCount(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

/** Returns null when the predicate set cannot be served from the summary. */
export async function querySummaryPage(
  ctx: SummaryPageContext,
  params: CohortSearchParams,
  totalCases: number
): Promise<CohortPaginatedResult | null> {
  const summary = buildSummaryQueryParts(
    params,
    totalCases,
    ctx.schema,
    cohortPageLookup(params, 'postgres', ctx.compoundHet !== null),
    ctx.compoundHet
  )
  if (summary.unavailable) return null
  const { orderBy, keyset } = summary.parts
  const buildTotalsJoin = summaryBuildTotalsJoin(ctx.tbl, ctx.carrierTotals)

  const scope = keyset ? cohortKeysetScope(params) : ''
  const seek = keyset ? decodeCohortCursor(scope, params.cursor) : null
  const limit = params.limit ?? 50
  const offset = seek !== null ? 0 : (params.offset ?? 0)
  // A page that starts at the carriers has all matches at hand: it counts them as well.
  // Not from the compound-het index: there, counting takes longer than finding.
  const { fromCarriers, with: statementWith = '' } = summary.parts.carriers
  const countsItself = fromCarriers && statementWith === '' && seek === null && limit > 0

  const countMatches = async (): Promise<number> => {
    // Counting reads every match, so it starts at the carriers.
    const { parts } = buildSummaryQueryParts(
      params,
      totalCases,
      ctx.schema,
      'carriers',
      ctx.compoundHet
    )
    const countResult = await runNamedDynamic<{ total_count?: unknown }>(ctx.pool, {
      baseName: 'cohort:summary_count',
      text:
        parts.carriers.matches !== null
          ? `SELECT COUNT(*)::bigint AS total_count FROM ${parts.carriers.matches}`
          : `${parts.carriers.with ?? ''} ${buildSummaryCountSql(
              ctx.table,
              parts.whereParts,
              parts.needsBuildTotals ? buildTotalsJoin : ''
            )}`,
      values: parts.values,
      schema: ctx.schema
    })
    return toCount(countResult.rows[0]?.total_count)
  }
  const isCountNeeded = params._count_needed !== false
  const countedFirst = isCountNeeded && !countsItself
  let totalCount = countedFirst ? await countMatches() : 0

  /** The conditions of `parts` and of the cursor, with their values. */
  const listing = (
    parts: SummaryQueryParts
  ): { conditions: string[]; bound: unknown[]; after: string } => {
    const bound = [...parts.values]
    if (seek === null) return { conditions: parts.whereParts, bound, after: '' }
    const placeholders = COHORT_KEYSET_FIELDS.map((field, index) => {
      bound.push(seek[index])
      const cast = field === 'carrier_count' || field === 'pos' ? 'bigint' : 'text'
      return `$${bound.length}::${cast}`
    })
    const after = cohortKeysetPredicate('cvs', 'postgres', placeholders)
    return { conditions: [...parts.whereParts, after], bound, after }
  }

  const readPage = async (
    source: string,
    parts = summary.parts
  ): Promise<Array<Record<string, unknown>>> => {
    const { conditions, bound } = listing(parts)
    const result = await runNamedDynamic<Record<string, unknown>>(ctx.pool, {
      baseName: seek !== null ? 'cohort:summary_page_keyset' : 'cohort:summary_page',
      text: `${parts.carriers.with ?? ''} ${buildSummaryPageSql(
        source,
        conditions,
        orderBy,
        totalCases,
        bound.length + 1,
        bound.length + 2,
        buildTotalsJoin,
        countsItself
      )}`,
      values: [...bound, limit, offset],
      schema: ctx.schema
    })
    return result.rows
  }

  /** What the page reads when the compound-het index is read as `step` says. */
  const partsOfStep = (step: CompoundHetIndexRead['step']): SummaryQueryParts =>
    buildSummaryQueryParts(
      step === 'window' ? withoutCarrierFields(params) : params,
      totalCases,
      ctx.schema,
      'carriers',
      { twins: ctx.compoundHet?.twins === true, step }
    ).parts

  const isWindowWorthwhile = async (): Promise<boolean> => {
    const parts = partsOfStep('sample')
    const from = `${ctx.table} cvs ${parts.needsBuildTotals ? buildTotalsJoin : ''}
        ${parts.whereParts.length > 0 ? `WHERE ${parts.whereParts.join(' AND ')}` : ''}
        ${keyset ? orderBy : ''}`
    const { rows: found } = await runNamedDynamic<Record<string, unknown>>(ctx.pool, {
      baseName: 'cohort:compound_het_sample',
      text: windowSampleSql('cvs.id', from, parts.carriers.sample ?? ''),
      values: parts.values,
      schema: ctx.schema
    })
    return windowFillsPage(found[0])
  }

  const readWindow = async (size: number): Promise<CompoundHetWindow> => {
    const parts = partsOfStep('window')
    const { conditions, bound } = listing(parts)
    const found = await runNamedDynamic<{ id: string }>(ctx.pool, {
      baseName: 'cohort:compound_het_window',
      text: `${parts.carriers.with ?? ''} SELECT cvs.id FROM ${ctx.table} cvs ${buildTotalsJoin}
        WHERE ${conditions.join(' AND ')} ${orderBy} LIMIT ${size}`,
      values: bound,
      schema: ctx.schema
    })
    const ids = found.rows.map((row) => row.id)
    const genes = await ctx.pool.query<{ gene_symbol: string }>(
      windowGenesSql({ dialect: 'postgres', table: ctx.tbl }, '$1'),
      [JSON.stringify(ids)]
    )
    return { ids, genes: genes.rows.map((row) => row.gene_symbol) }
  }

  let rows: Array<Record<string, unknown>> = []
  let complete = countedFirst && totalCount === 0
  const isSearch = (params.search_term ?? '').trim() !== ''
  // Not with an inheritance filter: it may read every carrier whatever the page is.
  const hasWindow = isSearch && (params.inheritance_modes ?? []).length === 0
  if (hasWindow && keyset && offset + limit <= SEARCH_WINDOW) {
    const { after } = listing(summary.parts)
    rows = await readPage(
      `(SELECT cvs.* FROM ${ctx.table} cvs ${after === '' ? '' : `WHERE ${after}`} ${orderBy} LIMIT ${SEARCH_WINDOW})`
    )
  }
  const windowSize = ctx.compoundHet !== null && !complete ? compoundHetWindowSize(params) : null
  if (windowSize !== null && (await isWindowWorthwhile())) {
    const window = await readWindow(windowSize)
    rows = await readPage(ctx.table, partsOfStep(window))
    complete = window.ids.length < windowSize
  }
  const readsAll = rows.length < limit && !complete
  if (readsAll) rows = await readPage(ctx.table)

  // A window knows only its own matches. No row at an offset: the matches, if any, are on
  // the pages before.
  const counted = countsItself && readsAll && (rows.length > 0 || offset === 0)
  if (counted) totalCount = toCount(rows[0]?._total_count)
  else if (isCountNeeded && !countedFirst) totalCount = await countMatches()
  const last = rows.length > 0 ? rows[rows.length - 1] : undefined
  const nextCursor =
    keyset && rows.length === limit && last !== undefined
      ? encodeCohortCursor(scope, {
          ...last,
          carrier_count: toCount(last.carrier_count),
          pos: toCount(last.pos),
          variant_type: last._keyset_variant_type,
          genome_build: last._keyset_genome_build
        })
      : undefined

  return {
    data: rows.map((row) => ctx.toVariant(row)),
    total_count: totalCount,
    ...(counted ? { counted } : {}),
    ...(nextCursor !== undefined ? { next_cursor: nextCursor } : {}),
    ...(seek !== null ? { paging: 'keyset' as const } : {})
  }
}
