/**
 * Postgres counterpart of the SQLite AssociationDataBuilder (desktop).
 *
 * Same filter semantics: the WHERE clause comes from the shared
 * `buildBaseWhere` (scope `cohort-burden`) and `buildExtensionJoinClauses`
 * helpers, rewritten from SQLite placeholders/collation to Postgres. Rows are
 * grouped into genes by the shared `GeneBatcher`, so desktop and web feed
 * identical inputs to the statistical tests.
 */
import type { Pool, PoolClient } from 'pg'

import { buildBaseWhere, type BaseFilterInput } from '../../database/variant-where-builder'
import { escapeLikePattern } from '../../database/search/search-clause-emitter'
import { buildExtensionJoinClauses } from '../../database/variant-extension-registry'
import {
  assertSingleGenomeBuild,
  buildCovariateMap,
  type AssociationVariantRow,
  type CaseMetaRow,
  type CaseMetricRow
} from '../../statistics/contingency'
import { emptyBatch, GeneBatcher } from '../../statistics/gene-batches'
import { geneListKeys, resolveGeneList, type ResolvedGeneList } from '../../statistics/gene-list'
import type { AssociationBatch, AssociationRunNotes, VariantFilters } from '../../statistics/types'
import { gtDosageSql } from '../../../shared/sql/genotype-dosage'
import { autosomeSql, chrRankSql } from '../../../shared/sql/chromosome-order'
import { quoteIdentifier } from './identifiers'
import { carrierRanks } from './cohort-summary-representative-sql'
import { liftClientQueryTimeout, runOrDestroy } from './long-running-client'

type Queryable = Pick<PoolClient, 'query'>

/** Reading and sorting the variants of a large cohort outlasts the 30 s of pooled queries. */
const STATEMENT_TIMEOUT_MS = 30 * 60 * 1000
/** Between two fetches the run may test a batch of genes, but not stop. */
const IDLE_TIMEOUT_MS = 5 * 60 * 1000
const FETCH_ROWS = 2000

const EXTENSION_TABLES = ['variant_sv', 'variant_cnv', 'variant_str']

/**
 * Rewrite a SQLite fragment from the shared builders for Postgres:
 * `?` → `$n` (numbered from `firstIndex`), `LIKE ? COLLATE NOCASE` → `ILIKE`,
 * and unqualified extension tables → schema-qualified.
 */
export function toPostgresFragment(
  sql: string,
  firstIndex: number,
  schemaName: string
): { sql: string; next: number } {
  let index = firstIndex
  // Cast LHS to ::text so ILIKE and empty-string null checks work on integer/float
  // columns and function expressions (e.g. ABS(v.sv_length), sv.sv_is_precise, cadd).
  let out = sql.replace(
    /(\b[a-zA-Z_][a-zA-Z0-9_.]*(?:\([^)]*\))?)\s+LIKE \? ESCAPE '\\' COLLATE NOCASE/g,
    "$1::text ILIKE ? ESCAPE '\\'"
  )
  out = out.replace(/ LIKE \? COLLATE NOCASE/g, ' ILIKE ?')
  out = out.replace(/(\b[a-zA-Z_][a-zA-Z0-9_.]*)\s*=\s*''/g, "$1::text = ''")
  out = out.replace(/(\b[a-zA-Z_][a-zA-Z0-9_.]*)\s*<>\s*''/g, "$1::text <> ''")
  out = out.replace(/\?/g, () => `$${index++}`)
  for (const table of EXTENSION_TABLES) {
    out = out.replace(new RegExp(`JOIN ${table} `, 'g'), `JOIN ${schemaName}."${table}" `)
  }
  return { sql: out, next: index }
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function toAssociationVariantRow(row: Record<string, unknown>): AssociationVariantRow {
  return {
    gene_symbol: String(row.gene_symbol),
    case_id: Number(row.case_id),
    variant_key: String(row.variant_key),
    gt_num: typeof row.gt_num === 'string' ? row.gt_num : null,
    // NULL dosage is carried as it is; contingency.ts decides what is missing (rowDosage).
    dosage: toNumberOrNull(row.dosage),
    gnomad_af: toNumberOrNull(row.gnomad_af),
    cadd: toNumberOrNull(row.cadd)
  }
}

export class PostgresAssociationDataBuilder {
  private readonly schemaName: string

  constructor(
    private readonly pool: Pick<Pool, 'connect'>,
    schema: string
  ) {
    this.schemaName = quoteIdentifier(schema)
  }

  /**
   * The genes of a run, in order of their symbol, all from one snapshot on one connection. It goes
   * back to the pool after the last batch, or when the caller stops.
   */
  async *batches(
    groupA_ids: number[],
    groupB_ids: number[],
    filters: VariantFilters,
    covariateNames: string[]
  ): AsyncGenerator<AssociationBatch> {
    const client = await this.pool.connect()
    const restoreQueryTimeout = liftClientQueryTimeout(client)
    let failure: Error | undefined
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
      await client.query(`SET LOCAL idle_in_transaction_session_timeout = ${IDLE_TIMEOUT_MS}`)
      // Every row is read: plan for all of them, not for a quick first page.
      await client.query('SET LOCAL cursor_tuple_fraction = 1')
      yield* this.readBatches(client, groupA_ids, groupB_ids, filters, covariateNames)
    } finally {
      failure = await runOrDestroy(client, 'ROLLBACK')
      restoreQueryTimeout()
      client.release(failure)
    }
  }

  private async *readBatches(
    client: Queryable,
    groupA_ids: number[],
    groupB_ids: number[],
    requested: VariantFilters,
    covariateNames: string[]
  ): AsyncGenerator<AssociationBatch> {
    if (
      new Set(groupA_ids).size !== groupA_ids.length ||
      new Set(groupB_ids).size !== groupB_ids.length
    ) {
      throw new Error('Duplicate case IDs in groupA or groupB')
    }

    const allIds = [...groupA_ids, ...groupB_ids]
    if (allIds.length === 0) {
      yield emptyBatch({ non_autosomal_variants: 0 })
      return
    }

    const builds = await client.query<{ genome_build: string | null }>(
      `SELECT DISTINCT genome_build FROM ${this.schemaName}.cases WHERE id = ANY($1::bigint[])`,
      [allIds]
    )
    assertSingleGenomeBuild(builds.rows.map((r) => r.genome_build))

    const geneList = await this.resolveGenes(client, allIds, requested.gene_list)
    if (geneList?.symbols.length === 0) {
      yield emptyBatch({ non_autosomal_variants: 0, unmatched_genes: geneList.unmatched })
      return
    }
    const filters: VariantFilters = { ...requested, gene_list: geneList?.symbols }
    const notes: AssociationRunNotes = {
      non_autosomal_variants: await this.countNonAutosomalVariants(client, allIds, filters),
      ...(geneList !== null && { unmatched_genes: geneList.unmatched })
    }
    const covariateMap =
      covariateNames.length > 0
        ? await this.loadCovariates(client, allIds, covariateNames)
        : new Map<number, number[]>()

    const batcher = new GeneBatcher(groupA_ids, groupB_ids, covariateMap, notes)
    await this.openVariantRows(client, allIds, filters)
    for (;;) {
      const { rows } = await client.query<Record<string, unknown>>(
        `FETCH FORWARD ${FETCH_ROWS} FROM association_rows`
      )
      for (const row of rows) {
        const batch = batcher.add(toAssociationVariantRow(row), Number(row.total_genes))
        if (batch !== null) yield batch
      }
      if (rows.length < FETCH_ROWS) break
    }
    yield batcher.last()
  }

  /** The stored spellings of the listed genes in the selected cases; null without a gene list. */
  private async resolveGenes(
    client: Queryable,
    allIds: number[],
    geneList: string[] | undefined
  ): Promise<ResolvedGeneList | null> {
    const keys = geneListKeys(geneList ?? [])
    if (geneList === undefined || keys.length === 0) return null
    // ILIKE without wildcards is equality without case, and can use the trigram index.
    const { rows } = await client.query<{ gene_symbol: string }>(
      `SELECT DISTINCT gene_symbol FROM ${this.schemaName}."variants"
        WHERE case_id = ANY($1::bigint[]) AND gene_symbol ILIKE ANY($2::text[])`,
      [allIds, keys.map(escapeLikePattern)]
    )
    return resolveGeneList(
      geneList,
      rows.map((row) => row.gene_symbol)
    )
  }

  private buildSiteFilter(
    allIds: number[],
    filters: VariantFilters,
    autosomeCondition: string
  ): { joins: string; whereParts: string[]; params: unknown[] } {
    const baseInput: BaseFilterInput = {
      gnomad_af_max: filters.gnomad_af_max,
      cadd_min: filters.cadd_min,
      consequences: filters.consequences,
      clinvars: filters.clinvars,
      funcs: filters.funcs,
      gene_list: filters.gene_list,
      column_filters: filters.column_filters
    }
    const tbl = (table: string): string => `${this.schemaName}."${table}"`
    const base = buildBaseWhere(baseInput, {
      baseAlias: 'v',
      scope: 'cohort-burden',
      dialect: 'postgres',
      severityRanks: carrierRanks('v', tbl)
    })
    const ext = buildExtensionJoinClauses(filters.column_filters ?? {}, 'v')

    const params: unknown[] = [allIds]
    const whereParts = ['v.case_id = ANY($1::bigint[])', autosomeCondition]
    let next = 2
    if (base.sql !== '') {
      const converted = toPostgresFragment(base.sql, next, this.schemaName)
      whereParts.push(converted.sql)
      next = converted.next
      params.push(...base.params)
    }
    if (ext.whereClause !== '') {
      const converted = toPostgresFragment(ext.whereClause, next, this.schemaName)
      whereParts.push(converted.sql)
      params.push(...ext.params)
    }
    const joins = toPostgresFragment(ext.joins, next, this.schemaName).sql

    return { joins, whereParts, params }
  }

  private async countNonAutosomalVariants(
    client: Queryable,
    allIds: number[],
    filters: VariantFilters
  ): Promise<number> {
    const { joins, whereParts, params } = this.buildSiteFilter(
      allIds,
      filters,
      `${chrRankSql('v.chr')} > 22`
    )

    const result = await client.query<{ count: string }>(
      `SELECT COUNT(*) FROM (
         SELECT DISTINCT v.chr, v.pos, v.ref, v.alt
         FROM ${this.schemaName}."variants" v
         ${joins}
        WHERE ${whereParts.join(' AND ')}
      ) t`,
      params
    )
    return Number(result.rows[0].count)
  }

  /** Open the cursor `association_rows`, in gene order. */
  private async openVariantRows(
    client: Queryable,
    allIds: number[],
    filters: VariantFilters
  ): Promise<void> {
    const { joins, whereParts, params } = this.buildSiteFilter(
      allIds,
      filters,
      autosomeSql('v.chr')
    )

    const sql = `WITH picked AS (SELECT unnest($1::bigint[]) AS id),
       selected AS (
         SELECT DISTINCT v.gene_symbol, v.chr, v.pos, v.ref, v.alt
         FROM ${this.schemaName}."variants" v
         ${joins}
         WHERE ${whereParts.join(' AND ')}
       )
       SELECT s.gene_symbol,
              r.case_id,
              r.chr || ':' || r.pos::text || ':' || r.ref || ':' || r.alt AS variant_key,
              r.gt_num,
              ${gtDosageSql('r.gt_num')} AS dosage,
              r.gnomad_af,
              r.cadd,
              (SELECT COUNT(DISTINCT gene_symbol) FROM selected) AS total_genes
         FROM selected s
         JOIN ${this.schemaName}."variants" r ON r.chr = s.chr AND r.pos = s.pos AND r.ref = s.ref AND r.alt = s.alt
        WHERE r.case_id IN (SELECT id FROM picked)
        ORDER BY s.gene_symbol COLLATE "C", r.chr COLLATE "C", r.pos, r.ref COLLATE "C", r.alt COLLATE "C", r.case_id`

    await client.query(`DECLARE association_rows NO SCROLL CURSOR FOR ${sql}`, params)
  }

  private async loadCovariates(
    client: Queryable,
    caseIds: number[],
    covariateNames: string[]
  ): Promise<Map<number, number[]>> {
    const meta = await client.query<Record<string, unknown>>(
      `SELECT case_id, sex, age FROM ${this.schemaName}."case_metadata"
        WHERE case_id = ANY($1::bigint[])`,
      [caseIds]
    )
    const metrics = await client.query<Record<string, unknown>>(
      `SELECT cm.case_id, md.name, cm.numeric_value
         FROM ${this.schemaName}."case_metrics" cm
         JOIN ${this.schemaName}."metric_definitions" md ON cm.metric_id = md.id
        WHERE cm.case_id = ANY($1::bigint[]) AND md.name = ANY($2::text[])`,
      [caseIds, covariateNames]
    )
    const metaRows: CaseMetaRow[] = meta.rows.map((row) => ({
      case_id: Number(row.case_id),
      sex: typeof row.sex === 'string' ? row.sex : null,
      age: toNumberOrNull(row.age)
    }))
    const metricRows: CaseMetricRow[] = metrics.rows.map((row) => ({
      case_id: Number(row.case_id),
      name: String(row.name),
      numeric_value: toNumberOrNull(row.numeric_value)
    }))
    return buildCovariateMap(caseIds, covariateNames, metaRows, metricRows)
  }
}
