import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import type { VarlensDatabase } from '../../shared/types/database-schema'
import type { Variant } from './types'
import type { VariantQueryBuilder } from './VariantFilterBuilder'
import { parseSearch, unquoteTerm } from '../../shared/utils/boolean-search'
import {
  classifySearchAst,
  composeSearchClauses,
  escapeLikePattern,
  type SearchClause
} from './search/search-clause-emitter'
import { EXTENSION_FTS_TABLES } from './variant-extension-registry'
import { VARIANT_TERMS_FTS_TABLE } from './fts-trigger-management'
import { mainLogger } from '../services/MainLogger'

/**
 * FTS5 search and gene symbol lookup for variants.
 *
 * Extracted from VariantRepository to isolate search logic
 * (boolean parsing, HGVS fallback, FTS5 MATCH) into a focused module.
 */
export class VariantSearchService {
  constructor(
    private readonly db: DatabaseType,
    private readonly kysely: Kysely<VarlensDatabase>
  ) {}

  /**
   * Apply FTS5 search filter to a Kysely query.
   * Handles boolean operators (AND/OR/NOT) and HGVS pattern matching.
   *
   * Routes through the classify-then-compose path so FTS term leaves
   * expand into a UNION subquery across `variants_fts`, `variant_terms_fts`
   * and every extension FTS table (`variant_sv_fts`, `variant_str_fts`, ...).
   */
  applySearchFilter(query: VariantQueryBuilder, searchQuery: string): VariantQueryBuilder {
    const term = searchQuery.trim()
    if (term === '') return query

    const ast = parseSearch(term, (e) =>
      mainLogger.warn(
        'Malformed boolean search expression, falling back to plain words: ' +
          (e instanceof Error ? e.message : String(e)),
        'VariantSearchService'
      )
    )
    return this.applyComposedSearchClause(query, classifySearchAst(ast))
  }

  /**
   * Apply a single search token (FTS5 UNION or HGVS pattern).
   *
   * Routes through the same composer as the boolean AST path so HGVS
   * tokens become base-table LIKE and FTS tokens become the UNION of
   * all FTS tables.
   */
  applySingleSearchToken(query: VariantQueryBuilder, token: string): VariantQueryBuilder {
    const clause = classifySearchAst({ type: 'term', value: unquoteTerm(token) })
    return this.applyComposedSearchClause(query, clause)
  }

  /**
   * Compose a SearchClause into SQL + params and interpolate into a Kysely
   * query via the same sql template pattern used by extension filters.
   * Shared by applySearchFilter (boolean AST path) and applySingleSearchToken
   * (single-term shortcut).
   */
  private applyComposedSearchClause(
    query: VariantQueryBuilder,
    clause: SearchClause
  ): VariantQueryBuilder {
    // NOTE: `EXTENSION_FTS_TABLES` is the full static list (SV + STR). We
    // emit `variants_fts UNION variant_sv_fts UNION variant_str_fts` even
    // for single-SNV cases where the two extension arms are empty. A
    // dynamic variant — filtering the UNION by `ensureTypesPresent(scope)`
    // — would avoid opening the empty tables at query time, but the test
    // matrix for scope-dependent FTS composition is non-trivial and the
    // perf cost is negligible at typical scale (empty FTS tables are
    // near-free to query). Leaving this as a deliberate simplicity win.
    const { sql: composedSql, params } = composeSearchClauses(clause, {
      baseFts: 'variants_fts',
      extensionFts: [{ ftsTable: VARIANT_TERMS_FTS_TABLE }, ...EXTENSION_FTS_TABLES]
    })
    const segments = composedSql.split('?')
    let rawExpr = sql<boolean>`${sql.raw(segments[0])}`
    for (let i = 0; i < params.length; i++) {
      rawExpr = sql<boolean>`${rawExpr}${params[i]}${sql.raw(segments[i + 1])}`
    }
    return query.where(rawExpr)
  }

  /** The first `limit` variants of a case that its search box would find. */
  searchVariants(caseId: number, query: string, limit: number = 50): Variant[] {
    if (query.trim() === '') return []
    const variants: VariantQueryBuilder = this.kysely
      .selectFrom('variants')
      .selectAll('variants')
      .where('case_id', '=', caseId)
    const compiled = this.applySearchFilter(variants, query).orderBy('id').limit(limit).compile()
    return this.db.prepare(compiled.sql).all(...compiled.parameters) as Variant[]
  }

  /**
   * Get distinct gene symbols matching a query prefix.
   */
  getGeneSymbols(caseId: number, query: string, limit: number = 50): string[] {
    const compiled = this.kysely
      .selectFrom('variants')
      .select('gene_symbol')
      .distinct()
      .where('case_id', '=', caseId)
      .where(sql<boolean>`gene_symbol LIKE ${`${escapeLikePattern(query)}%`} ESCAPE '\\'`)
      .where('gene_symbol', 'is not', null)
      .orderBy('gene_symbol')
      .limit(limit)
      .compile()
    const results = this.db.prepare(compiled.sql).all(...compiled.parameters) as {
      gene_symbol: string
    }[]
    return results.map((r) => r.gene_symbol)
  }
}
