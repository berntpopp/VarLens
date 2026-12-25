/**
 * Sprint A PR-3 C2 — PostgresCohortSummaryRepository.
 *
 * Materialises the deduped cohort variant summary for the Postgres backend.
 * Mirrors the SQLite source of truth in src/shared/sql/cohort-summary-rebuild.ts
 * and src/main/database/CohortSummaryService.ts:
 *
 *   - rebuild(): DELETE + INSERT from the deduped CTE (Pass-2 #4 — duplicate
 *     per-case rows count once). has_star/has_comment/acmg_best are derived
 *     from variant_annotations + case_variant_annotations at insertion time
 *     (Pass-9 #8 — otherwise every rebuild would reset the flags to false).
 *     cohort_frequency is not maintained here: readers derive it from
 *     carrier_count and the visible cases of the row's genome build (see
 *     postgres-cohort-summary-query.ts), so no import or deletion has to
 *     rewrite rows it did not touch.
 *
 * Note on column names: the Postgres workflow schema names the comment columns
 * global_comment / per_case_comment and the ACMG column acmg_classification
 * (src/main/storage/postgres/migrations/sql/0005_create_workflow_tables.sql) —
 * not the placeholder names in the plan. The variants table has no variant_key
 * column, so it is composed inline as chr:pos:ref:alt to match SQLite.
 *
 * The remaining methods are stubbed for the subsequent Sprint A tasks.
 */
import { comparedColumnSql } from '../../../shared/sql/unsigned-columns'
import type { PoolClient } from 'pg'
import { alleleKeySql } from './allele-key-sql'
import { clearCompoundHetIndex } from './compound-het-index-job'
import { quoteIdentifier } from './identifiers'
import { refreshAnnotationFlags } from './cohort-annotation-flags-sql'
import {
  ANNOTATION_FLAG_COLUMNS,
  annotationFlagCtes,
  annotationFlagJoins
} from './cohort-summary-flags-sql'
import {
  addPreparedCaseToGeneSummary,
  discardPreparedCaseGenePairs,
  prepareCaseGenePairs,
  rebuildGeneSummary,
  removeCaseFromGeneSummary
} from './cohort-gene-summary-sql'
import {
  consumeSummaryRebuildRequests,
  getCohortSummaryState,
  markCohortSummaryStale,
  summaryAwaitsRebuild
} from './cohort-summary-state-sql'
import {
  countAddedCoordinatesSql,
  recountUniqueVariants,
  UPSERT_RETURNING_SQL
} from './cohort-unique-variants-sql'
import { CASE_AGG_TABLE, dropCaseAggregate, stageCaseAggregate } from './cohort-case-aggregate-sql'
import {
  countVisibleVariantRows,
  planRebuildChunks,
  readChromosomeRanges
} from './cohort-summary-rebuild-chunks'
import {
  caseContributionCte,
  mergeRepresentativeAssignment,
  removeCaseFromSummary,
  summaryRowsCte
} from './cohort-summary-representative-sql'

interface ScopedClient {
  schema: string
  client: PoolClient
}

/**
 * Filterable base columns mirrored verbatim from the SQLite source of truth
 * BASE_SORTABLE_COLUMNS (src/main/database/VariantFilterBuilder.ts) — the exact
 * column set whose per-case metadata getAllColumnMetas computes in SQLite. The
 * Postgres `variants` table uses identical physical column names, so key and
 * SQL column coincide. Kept local because VariantFilterBuilder is Kysely/SQLite
 * side and must not be imported into the Postgres path.
 */
const META_COLUMNS = [
  'chr',
  'pos',
  'gene_symbol',
  'omim_mim_number',
  'func',
  'consequence',
  'transcript',
  'cdna',
  'aa_change',
  'gt_num',
  'gnomad_af',
  'cadd',
  'qual',
  'hpo_sim_score',
  'clinvar',
  'moi',
  'hpo_match',
  'variant_type',
  'end_pos',
  'sv_type',
  'sv_length',
  'caller'
] as const

/**
 * Numeric columns get MIN/MAX in min_value/max_value (sv_length unsigned),
 * the columns SQLite treats as numeric (NUMERIC_COLUMN_FILTER_KEYS).
 */
const META_NUMERIC_COLUMNS = new Set<string>([
  'pos',
  'gnomad_af',
  'cadd',
  'qual',
  'hpo_sim_score',
  'end_pos',
  'sv_length'
])

/**
 * Low-cardinality threshold mirroring SQLite's DISTINCT_THRESHOLD — columns at
 * or below this distinct count get their distinct_values array materialised.
 */
const META_DISTINCT_THRESHOLD = 50

/** One case's contribution per summary key (`per_case`), shared by add/remove. */
export const SCOPED_DEDUPED_AGG_SQL = (tbl: (t: string) => string, includeProvisional = false) =>
  caseContributionCte(tbl, includeProvisional)

export class PostgresCohortSummaryRepository {
  /**
   * Rebuild the summary from the visible variants, one statement per chunk of
   * the genome (./cohort-summary-rebuild-chunks.ts): no statement grows with
   * the whole cohort, so none runs into the rebuild's statement timeout.
   * Call inside a transaction that holds the summary write lock; readers keep
   * the previous rows until it commits. `rowsPerChunk` is for tests.
   */
  async rebuild({
    schema,
    client,
    rowsPerChunk
  }: ScopedClient & { rowsPerChunk?: number }): Promise<void> {
    const tbl = (t: string): string => `${quoteIdentifier(schema)}."${t}"`

    // Requests left by writers that could not get the lock: this rebuild
    // serves the ones it can see (before it reads the variants).
    await consumeSummaryRebuildRequests({ schema, client })

    // DELETE, not TRUNCATE: TRUNCATE takes ACCESS EXCLUSIVE and blocks every
    // cohort reader until the rebuild commits. With DELETE, readers keep the
    // previous rows (MVCC) and autovacuum reclaims the old versions.
    await client.query(`DELETE FROM ${tbl('cohort_variant_summary')}`)
    await clearCompoundHetIndex(client, schema)

    const chunks = planRebuildChunks(
      await readChromosomeRanges(client, tbl),
      await countVisibleVariantRows(client, tbl),
      rowsPerChunk
    )
    // A summary key never spans two chunks. The flag CTEs aggregate the
    // annotation tables, which are tiny next to the variants.
    const insertChunk = `
      INSERT INTO ${tbl('cohort_variant_summary')}
        (chr, pos, end_pos, ref, alt, variant_type, genome_build,
         gene_symbol, cdna, aa_change, consequence, func, clinvar,
         gnomad_af, cadd, transcript, omim_mim_number, impact_rank, clinvar_rank,
         sv_length, sv_type,
         carrier_count, het_count, hom_count, variant_key,
         has_star, has_comment, acmg_best, cohort_frequency)
      ${summaryRowsCte(tbl, 'v.chr = $1 AND v.pos >= $2 AND v.pos < $3')},
      ${annotationFlagCtes(tbl)}
      SELECT
        a.chr, a.pos, a.end_pos, a.ref, a.alt, a.variant_type, a.genome_build,
        a.gene_symbol, a.cdna, a.aa_change, a.consequence, a.func, a.clinvar,
        a.gnomad_af, a.cadd, a.transcript, a.omim_mim_number, a.impact_rank, a.clinvar_rank,
        a.sv_length, a.sv_type,
        a.carrier_count, a.het_count, a.hom_count,
        a.chr || ':' || a.pos || ':' || a.ref || ':' || a.alt AS variant_key,
        -- Pass-9 #8: derive flag columns from current annotation tables.
        ${ANNOTATION_FLAG_COLUMNS},
        NULL AS cohort_frequency  -- unused: frequency is derived at read time
      FROM agg a
      ${annotationFlagJoins('a')}`
    for (const chunk of chunks) {
      await client.query(insertChunk, [chunk.chr, chunk.fromPos, chunk.toPos])
    }

    // The per-gene aggregates share this table's lifecycle: same rebuild.
    await rebuildGeneSummary({ schema, client })
    await recountUniqueVariants({ schema, client })

    // C1 lifecycle (Pass-7 MED #4): a completed rebuild clears the staleness
    // flags and records the rebuild time. last_rebuilt_at maps back to epoch ms
    // via getState's EXTRACT(EPOCH) (Pass-9 #6).
    await client.query(
      `UPDATE ${tbl('cohort_summary_state')}
       SET is_stale = false, stale_reason = NULL, stale_at = NULL, last_rebuilt_at = now()
       WHERE id = 1`
    )

    // Last: an annotation saved while the chunks above were written left an
    // 'annotation' request instead of its flags (the lock was ours).
    await refreshAnnotationFlags(client, schema)
  }

  /**
   * Compute one case's contribution to the summary and the gene aggregates
   * into session-local temporary tables. Reads only the case's own rows and
   * writes no shared table, so it needs no summary write lock: an import runs
   * it before queueing for the lock and serialises only the upserts
   * (`incrementalAdd` with `prepared: true`).
   *
   * The tables are ANALYZEd before use. A case that was just imported has no
   * planner statistics: PostgreSQL would estimate one row for it and join the
   * annotation flags with a nested loop that rescans them per variant. With
   * real statistics the upserts are planned for what they are.
   */
  async prepareAdd({
    schema,
    client,
    caseId,
    includeProvisional = false
  }: ScopedClient & { caseId: number; includeProvisional?: boolean }): Promise<void> {
    const tbl = (t: string): string => `${quoteIdentifier(schema)}."${t}"`
    // Staged and ANALYZEd first so the upsert is planned with real row counts
    // (cohort-case-aggregate-sql.ts).
    await stageCaseAggregate({
      client,
      aggregateCte: SCOPED_DEDUPED_AGG_SQL(tbl, includeProvisional),
      caseId
    })
    await prepareCaseGenePairs({ schema, client, caseId, includeProvisional })
  }

  /**
   * Add one case's variants to the summary. INSERT … SELECT from the prepared
   * per-case aggregate, ON CONFLICT bumping all three counters simultaneously
   * (Pass-6 MED #3). Flags use OR semantics so an add never clears an existing
   * annotation flag; on the INSERT (brand-new row) path the flags come from the
   * same EXISTS expressions as rebuild().
   *
   * Call inside a transaction that holds the summary write lock. With
   * `prepared: true` the caller already ran `prepareAdd` on this connection
   * (outside the lock); otherwise it runs here.
   */
  async incrementalAdd({
    schema,
    client,
    caseId,
    includeProvisional = false,
    prepared = false
  }: ScopedClient & {
    caseId: number
    includeProvisional?: boolean
    prepared?: boolean
  }): Promise<void> {
    const tbl = (t: string): string => `${quoteIdentifier(schema)}."${t}"`
    // A summary that waits for its rebuild is left to it (summaryAwaitsRebuild).
    if (await summaryAwaitsRebuild({ schema, client })) {
      if (prepared) {
        await dropCaseAggregate(client)
        await discardPreparedCaseGenePairs(client)
      }
      return
    }
    if (!prepared) await this.prepareAdd({ schema, client, caseId, includeProvisional })

    // One statement: the upsert, and from what it inserted the unique-variant
    // counter (#460) plus the maintenance timestamp.
    await client.query(
      `
      WITH upserted AS (
      INSERT INTO ${tbl('cohort_variant_summary')} AS s
        (chr, pos, end_pos, ref, alt, variant_type, genome_build,
         gene_symbol, cdna, aa_change, consequence, func, clinvar,
         gnomad_af, cadd, transcript, omim_mim_number, impact_rank, clinvar_rank,
         sv_length, sv_type,
         carrier_count, het_count, hom_count, variant_key,
         has_star, has_comment, acmg_best, cohort_frequency)
      WITH ${annotationFlagCtes(tbl)}
      SELECT
        pc.chr, pc.pos, pc.end_pos, pc.ref, pc.alt, pc.variant_type, pc.genome_build,
        pc.gene_symbol, pc.cdna, pc.aa_change, pc.consequence, pc.func, pc.clinvar,
        pc.gnomad_af, pc.cadd, pc.transcript, pc.omim_mim_number,
        pc.impact_rank, pc.clinvar_rank,
        pc.sv_length, pc.sv_type,
        pc.carrier_delta, pc.het_delta, pc.hom_delta,
        pc.chr || ':' || pc.pos || ':' || pc.ref || ':' || pc.alt AS variant_key,
        -- Pass-9 #8: brand-new rows derive flags from current annotation tables.
        ${ANNOTATION_FLAG_COLUMNS},
        NULL AS cohort_frequency  -- unused: frequency is derived at read time
      FROM pg_temp.${CASE_AGG_TABLE} pc
      ${annotationFlagJoins('pc')}
      ON CONFLICT (chr, pos, ${alleleKeySql(tbl)}, variant_type, genome_build) DO UPDATE SET
        carrier_count = s.carrier_count + EXCLUDED.carrier_count,
        het_count = s.het_count + EXCLUDED.het_count,
        hom_count = s.hom_count + EXCLUDED.hom_count,
        -- Representative annotation: the more severe row, whole (#469).
        ${mergeRepresentativeAssignment('s')},
        -- Adds never clear annotation flags (OR semantics).
        has_star = s.has_star OR EXCLUDED.has_star,
        has_comment = s.has_comment OR EXCLUDED.has_comment
      ${UPSERT_RETURNING_SQL}
      )
      ${countAddedCoordinatesSql(tbl)}
    `
    )
    await dropCaseAggregate(client)
    await addPreparedCaseToGeneSummary({ schema, client })
  }

  /**
   * Remove one case's variants from the summary: recompute the representative
   * annotation it held, subtract all three counters simultaneously (Pass-6
   * MED #3), then DELETE any row that dropped to zero carriers (Pass-2 verdict
   * #1 — separate statement). See cohort-summary-representative-sql.ts.
   */
  async incrementalRemove({
    schema,
    client,
    caseId
  }: ScopedClient & { caseId: number }): Promise<void> {
    const tbl = (t: string): string => `${quoteIdentifier(schema)}."${t}"`
    if (await summaryAwaitsRebuild({ schema, client })) return

    await removeCaseFromSummary({
      schema,
      client,
      caseId,
      aggregateCte: SCOPED_DEDUPED_AGG_SQL(tbl)
    })
    await removeCaseFromGeneSummary({ schema, client, caseId })

    // C1 lifecycle: incremental maintenance records its time but never touches
    // is_stale — the summary stays valid (Pass-7 MED #4).
    await client.query(
      `UPDATE ${tbl('cohort_summary_state')} SET last_incremental_at = now() WHERE id = 1`
    )
  }
  /**
   * Recompute the per-case filter metadata cache. Mirrors SQLite's
   * getAllColumnMetas (src/main/database/VariantRepository.ts): one row per
   * filterable base column with distinct_count for every column, MIN/MAX for
   * numerics, and the sorted distinct_values array for low-cardinality columns
   * (≤ META_DISTINCT_THRESHOLD). DELETE-then-INSERT per C5a HIGH #2 so a refresh
   * fully repopulates the case's rows.
   */
  async refreshColumnMetas({
    schema,
    client,
    caseId,
    includeProvisional = false
  }: ScopedClient & { caseId: number; includeProvisional?: boolean }): Promise<void> {
    const tbl = (t: string): string => `${quoteIdentifier(schema)}."${t}"`
    const variantsTable = tbl(includeProvisional ? 'variants_all' : 'variants')

    await client.query(`DELETE FROM ${tbl('cohort_column_meta')} WHERE case_id = $1`, [caseId])

    // Single scan: COUNT(DISTINCT col) for every column, plus MIN/MAX for
    // numerics. Aliases are positional so the column order is deterministic.
    const aggSelect: string[] = []
    for (const col of META_COLUMNS) {
      aggSelect.push(`COUNT(DISTINCT "${col}") AS "cnt_${col}"`)
      if (META_NUMERIC_COLUMNS.has(col)) {
        aggSelect.push(`MIN(${comparedColumnSql(col, `"${col}"`)}) AS "min_${col}"`)
        aggSelect.push(`MAX(${comparedColumnSql(col, `"${col}"`)}) AS "max_${col}"`)
      }
    }
    const aggRes = await client.query(
      `SELECT ${aggSelect.join(', ')} FROM ${variantsTable} WHERE case_id = $1`,
      [caseId]
    )
    const aggRow = (aggRes.rows[0] ?? {}) as Record<string, string | number | null>

    // Second scan: distinct values for low-cardinality columns only.
    const lowCardinality = META_COLUMNS.filter((col) => {
      const cnt = Number(aggRow[`cnt_${col}`] ?? 0)
      return cnt > 0 && cnt <= META_DISTINCT_THRESHOLD
    })

    const distinctValuesByColumn = new Map<string, string[]>()
    if (lowCardinality.length > 0) {
      const unionParts = lowCardinality.map(
        (col) =>
          `SELECT '${col}' AS col_key, CAST("${col}" AS TEXT) AS val
             FROM ${variantsTable}
             WHERE case_id = $1 AND "${col}" IS NOT NULL
             GROUP BY "${col}"`
      )
      const distinctRes = await client.query<{ col_key: string; val: string }>(
        unionParts.join(' UNION ALL '),
        [caseId]
      )
      for (const row of distinctRes.rows) {
        let arr = distinctValuesByColumn.get(row.col_key)
        if (arr === undefined) {
          arr = []
          distinctValuesByColumn.set(row.col_key, arr)
        }
        arr.push(row.val)
      }
    }

    // Single multi-row INSERT for all columns (one round trip). min_value /
    // max_value / distinct_values are JSONB. Numeric min/max are coerced through
    // Number(...) before JSON.stringify so BIGINT-backed columns like `pos`
    // (node-pg returns these as strings) store as JSON numbers, matching
    // SQLite's raw-number shape and the float8 columns (gnomad_af, cadd, qual,
    // hpo_sim_score) which node-pg already returns as numbers.
    const valuesClauses: string[] = []
    const params: unknown[] = []
    for (const col of META_COLUMNS) {
      const distinctCount = Number(aggRow[`cnt_${col}`] ?? 0)
      const isNumeric = META_NUMERIC_COLUMNS.has(col)
      const minRaw = isNumeric ? (aggRow[`min_${col}`] ?? null) : null
      const maxRaw = isNumeric ? (aggRow[`max_${col}`] ?? null) : null
      const values = distinctValuesByColumn.get(col)
      const distinctValues =
        values !== undefined ? [...values].sort((a, b) => a.localeCompare(b)) : null

      const base = params.length
      valuesClauses.push(
        `($${base + 1}, $${base + 2}, $${base + 3}::jsonb, $${base + 4}::jsonb, $${base + 5}, $${base + 6}::jsonb)`
      )
      params.push(
        caseId,
        col,
        minRaw === null ? null : JSON.stringify(Number(minRaw)),
        maxRaw === null ? null : JSON.stringify(Number(maxRaw)),
        distinctCount,
        distinctValues === null ? null : JSON.stringify(distinctValues)
      )
    }

    await client.query(
      `INSERT INTO ${tbl('cohort_column_meta')}
         (case_id, column_name, min_value, max_value, distinct_count, distinct_values)
       VALUES ${valuesClauses.join(', ')}`,
      params
    )
  }

  /**
   * Drop a single case's column-meta rows. The ON DELETE CASCADE from C1 makes
   * this redundant when the case row is deleted in the same transaction, but C3
   * calls it explicitly to support the "remove without deleting case" path.
   */
  async removeColumnMetas({
    schema,
    client,
    caseId
  }: ScopedClient & { caseId: number }): Promise<void> {
    const tbl = (t: string): string => `${quoteIdentifier(schema)}."${t}"`
    await client.query(`DELETE FROM ${tbl('cohort_column_meta')} WHERE case_id = $1`, [caseId])
  }
  /**
   * Return the singleton lifecycle state in the existing IPC shape
   * { is_stale, last_rebuilt_at:number }. Delegates to getCohortSummaryState
   * in ./cohort-summary-state-sql (Pass-7 MED #4 + Pass-8 #7 + Pass-9 #6).
   */
  async getState(scope: ScopedClient): Promise<{ is_stale: boolean; last_rebuilt_at: number }> {
    return getCohortSummaryState(scope)
  }

  /**
   * Flag the summary stale with an explicit reason. Delegates to
   * markCohortSummaryStale in ./cohort-summary-state-sql (Pass-7 MED #4);
   * leaves last_rebuilt_at untouched so rebuild history is preserved.
   */
  async markStale(scope: ScopedClient & { reason: string }): Promise<void> {
    return markCohortSummaryStale(scope)
  }
}
