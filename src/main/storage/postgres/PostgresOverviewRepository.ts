import type { Pool, QueryResult } from 'pg'

import type {
  DatabaseOverview,
  OverviewCase,
  OverviewCohortGroup,
  OverviewPhenotype,
  OverviewTag
} from '../../../shared/types/database-overview'
import { annotationTotalsSql, readAnnotationTotals } from './annotation-totals-sql'
import { cohortVariantTotalsSql } from './cohort-gene-summary-sql'
import { checkCohortReadFreshness } from './cohort-read-freshness'
import { quoteIdentifier } from './identifiers'
import { runNamed } from './named-query'
import { toNumber, type Row } from './row-values'

type Queryable = Pick<Pool, 'query'>

function firstNumber(result: QueryResult<Row>, key: string): number {
  return toNumber(result.rows[0]?.[key])
}

export class PostgresOverviewRepository {
  private readonly schemaName: string
  private readonly schema: string

  constructor(
    private readonly pool: Queryable,
    schema: string
  ) {
    this.schema = schema
    this.schemaName = quoteIdentifier(schema)
  }

  async getOverview(): Promise<DatabaseOverview> {
    // The landing page never waits for, or fails on, the cohort summary: a
    // summary that needs a rebuild is refreshed in the background and the
    // figures taken from it are flagged, as the cohort view does.
    const { warnings } =
      typeof (this.pool as unknown as { connect?: unknown }).connect === 'function'
        ? await checkCohortReadFreshness({
            pool: this.pool as unknown as Pick<Pool, 'query' | 'connect'>,
            schema: this.schema
          })
        : {}
    // Maintained aggregates: none of the three reads a variant row.
    const totals = cohortVariantTotalsSql((table) => this.table(table))
    const [
      totalCasesResult,
      totalVariantsResult,
      uniqueVariantsResult,
      genesWithVariantsResult,
      annotationTotalsResult,
      casesResult,
      cohortGroupsResult,
      topPhenotypesResult,
      tagsResult
    ] = await Promise.all([
      runNamed<Row>(this.pool as Pool, {
        name: 'overview:total_cases:v1',
        text: `SELECT COUNT(*)::int AS total_cases FROM ${this.table('cases')}`,
        values: [],
        schema: this.schema
      }),
      runNamed<Row>(this.pool as Pool, {
        name: 'overview:total_variants:v2',
        text: `SELECT (${totals.totalVariants}) AS total_variants`,
        values: [],
        schema: this.schema
      }),
      runNamed<Row>(this.pool as Pool, {
        name: 'overview:unique_variants:v2',
        text: `SELECT (${totals.uniqueVariants}) AS unique_variants`,
        values: [],
        schema: this.schema
      }),
      runNamed<Row>(this.pool as Pool, {
        name: 'overview:genes_with_variants:v3',
        text: `SELECT (${totals.genesWithVariants}) AS genes_with_variants`,
        values: [],
        schema: this.schema
      }),
      this.pool.query<Row>(annotationTotalsSql(this.table('variant_annotations'))),
      this.pool.query<Row>(
        `
          SELECT c.id, c.name, c.variant_count, c.created_at, cm.affected_status
          FROM ${this.table('cases')} c
          LEFT JOIN ${this.table('case_metadata')} cm ON c.id = cm.case_id
          ORDER BY c.created_at DESC
        `
      ),
      this.pool.query<Row>(
        `
          SELECT cg.id, cg.name, cg.description, cg.created_at,
                 COUNT(ccl.case_id)::int AS member_count
          FROM ${this.table('cohort_groups')} cg
          LEFT JOIN ${this.table('case_cohort_links')} ccl ON cg.id = ccl.cohort_id
          GROUP BY cg.id, cg.name, cg.description, cg.created_at
          ORDER BY cg.name COLLATE "C"
        `
      ),
      this.pool.query<Row>(
        `
          SELECT hpo_id, MIN(hpo_label) AS hpo_label, COUNT(DISTINCT case_id)::int AS case_count
          FROM ${this.table('case_hpo_terms')}
          WHERE NOT excluded
          GROUP BY hpo_id
          ORDER BY case_count DESC, hpo_id ASC
          LIMIT 25
        `
      ),
      this.pool.query<Row>(
        `
          SELECT t.id, t.name, t.color, COUNT(vt.variant_id)::int AS usage_count
          FROM ${this.table('tags')} t
          LEFT JOIN ${this.table('variant_tags')} vt ON t.id = vt.tag_id
          GROUP BY t.id, t.name, t.color
          ORDER BY t.name COLLATE "C"
        `
      )
    ])

    const totalCases = firstNumber(totalCasesResult, 'total_cases')
    const totalVariants = firstNumber(totalVariantsResult, 'total_variants')

    return {
      summary: {
        total_cases: totalCases,
        total_variants: totalVariants,
        unique_variants: firstNumber(uniqueVariantsResult, 'unique_variants'),
        avg_variants_per_case: totalCases > 0 ? totalVariants / totalCases : 0,
        genes_with_variants: firstNumber(genesWithVariantsResult, 'genes_with_variants'),
        ...readAnnotationTotals(annotationTotalsResult.rows[0] ?? {})
      },
      cases: casesResult.rows.map((row) => this.toOverviewCase(row)),
      cohortGroups: cohortGroupsResult.rows.map((row) => this.toOverviewCohortGroup(row)),
      tags: tagsResult.rows.map((row) => this.toOverviewTag(row)),
      topPhenotypes: topPhenotypesResult.rows.map((row) => this.toOverviewPhenotype(row)),
      ...(warnings !== undefined ? { warnings } : {})
    }
  }

  private table(name: string): string {
    return `${this.schemaName}.${quoteIdentifier(name)}`
  }

  private toOverviewCase(row: Row): OverviewCase {
    return {
      id: toNumber(row.id),
      name: String(row.name),
      variant_count: toNumber(row.variant_count),
      created_at: toNumber(row.created_at),
      affected_status: row.affected_status === null ? null : String(row.affected_status)
    }
  }

  private toOverviewCohortGroup(row: Row): OverviewCohortGroup {
    return {
      id: toNumber(row.id),
      name: String(row.name),
      description: row.description === null ? null : String(row.description),
      created_at: toNumber(row.created_at),
      member_count: toNumber(row.member_count)
    }
  }

  private toOverviewTag(row: Row): OverviewTag {
    return {
      id: toNumber(row.id),
      name: String(row.name),
      color: String(row.color),
      usage_count: toNumber(row.usage_count)
    }
  }

  private toOverviewPhenotype(row: Row): OverviewPhenotype {
    return {
      hpo_id: String(row.hpo_id),
      hpo_label: String(row.hpo_label),
      case_count: toNumber(row.case_count)
    }
  }
}
