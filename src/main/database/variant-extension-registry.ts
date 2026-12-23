/**
 * Variant extension registry — main-process entry point.
 *
 * Re-exports the pure data module at `src/shared/types/variant-extension-registry-data.ts`
 * (types, `VARIANT_EXTENSION_REGISTRY`, derived key sets, `isExtensionColumnKey`,
 * `resolveExtensionColumnKey`) so the renderer can share the SAME registry
 * shape without crossing the Electron main-process boundary.
 *
 * This file additionally owns the SQL-emitting helpers that translate
 * `column_filters` into JOIN + WHERE clauses (`buildExtensionJoinClauses`)
 * and carrier-row conditions (`buildExtensionCarrierConditions`). Those helpers must
 * stay main-side because they are only ever called from the query builders.
 */
import type { ColumnFilter, ColumnFiltersParam } from '../../shared/types/column-filters'
import { NUMERIC_COLUMN_FILTER_KEYS } from '../../shared/filters/column-filter-validation'
import {
  VARIANT_EXTENSION_REGISTRY,
  resolveExtensionColumnKey,
  type ExtensionTypeKey
} from '../../shared/types/variant-extension-registry-data'
import { translateBareColumnFilter } from './variant-filter/column-filters'

export * from '../../shared/types/variant-extension-registry-data'

/** Whether a dotted extension key (`cnv.copy_number`) names a numeric column. */
function isNumericKey(dottedKey: string): boolean {
  return NUMERIC_COLUMN_FILTER_KEYS.has(dottedKey)
}

// ── Extension filter → JOIN + WHERE clause builder ────────────

/**
 * Result of translating column_filters into extension JOIN + WHERE clauses.
 *
 * Used by Path 1 (VariantFilterBuilder) to wire extension-table filters into
 * the case-scoped variant query. Path 2 (CohortService) uses a separate
 * `buildExtensionCarrierConditions` helper that wraps the same primitives.
 */
export interface BuildExtensionJoinResult {
  /**
   * Raw SQL fragment containing `LEFT JOIN` clauses for every distinct
   * extension table referenced by the filters. One line per table. Empty
   * string when no extension filters were present.
   *
   * NOTE: Only Path 3 (`AssociationDataBuilder`) consumes this raw string
   * form verbatim, because it composes its SQL by hand. Path 1
   * (`VariantFilterBuilder`) uses Kysely chain builders and drives joins
   * from `requiredJoinAliases` via `.leftJoin()` for type safety — it does
   * NOT use this string. Path 2 (`CohortService`) uses
   * `buildExtensionCarrierConditions` and doesn't need joins at all.
   */
  joins: string
  /**
   * Raw SQL fragment for the WHERE clause, joined by ` AND `. Parameter
   * placeholders use `?`. When a single extension type is referenced, an
   * implicit `<base>.variant_type = 'sv|cnv|str'` narrowing is prepended so
   * the query planner can use `idx_variants_type_case`.
   */
  whereClause: string
  /** Ordered placeholder values matching each `?` in `whereClause`. */
  params: (string | number)[]
  /**
   * When all extension filters target a single type, reports that type so
   * callers can fold it into higher-level narrowing (e.g. skip the LEFT
   * JOIN when the variant_type filter already added an INNER JOIN). `null`
   * when filters span multiple extension types (cross-type), in which case
   * the caller should NOT emit a single-type narrowing elsewhere.
   */
  implicitTypeNarrowing: ExtensionTypeKey | null
  /**
   * Set of extension type keys whose JOIN is required. Callers can use this
   * to skip adding duplicate joins when another code path already added the
   * same alias (e.g. `filter.variant_type === 'sv'` → `sv` join already
   * present).
   */
  requiredJoinAliases: Set<ExtensionTypeKey>
}

/**
 * Translate a `column_filters` map into an extension JOIN + WHERE plan.
 *
 * Scans every key for dotted extension keys (e.g. `cnv.copy_number`) and:
 * 1. Resolves each to its extension registry entry.
 * 2. Collects required LEFT JOINs (one per distinct extension type).
 * 3. Emits per-filter WHERE clauses using the extension join alias.
 * 4. Emits a single-type narrowing clause when only one extension type is
 *    referenced, so the query planner can use `idx_variants_type_case`.
 *
 * Bare keys (base columns like `gnomad_af`) and unknown dotted keys are
 * silently ignored — the base filter builder handles bare keys and unknown
 * keys are dropped defensively.
 *
 * NULL semantics: extension numeric range filters default to **exclude** NULL
 * (no extension row = variant not of that type → should not be returned),
 * unlike base filters which default to include. Callers can override via
 * `ColumnFilter.includeEmpty = true` on individual filters.
 */
export function buildExtensionJoinClauses(
  columnFilters: ColumnFiltersParam,
  baseVariantAlias: string,
  options: { skipImplicitNarrowing?: boolean } = {}
): BuildExtensionJoinResult {
  const params: (string | number)[] = []
  const whereFragments: string[] = []
  const joinSet = new Set<ExtensionTypeKey>()
  const typesSeen = new Set<ExtensionTypeKey>()

  for (const [key, filter] of Object.entries(columnFilters)) {
    const resolved = resolveExtensionColumnKey(key)
    if (resolved === null) continue
    joinSet.add(resolved.typeKey)
    typesSeen.add(resolved.typeKey)
    const col = `${resolved.def.joinAlias}.${resolved.column}`
    const clause = translateExtensionFilter(col, filter, params, isNumericKey(key))
    if (clause !== null) whereFragments.push(clause)
  }

  let implicit: ExtensionTypeKey | null = null
  if (typesSeen.size === 1) {
    const only = [...typesSeen][0]
    implicit = only
    // Prepend the single-type narrowing so query planner uses
    // idx_variants_type_case — UNLESS the caller has already emitted its own
    // `variant_type = X` predicate (e.g. Path 1 when filter.variant_type is
    // active), in which case duplicating the predicate inflates query plans.
    // `implicitTypeNarrowing` is still populated so callers that track
    // cross-type narrowing (AssociationDataBuilder / CohortService) see it.
    if (options.skipImplicitNarrowing !== true) {
      whereFragments.unshift(
        `${baseVariantAlias}.variant_type = '${VARIANT_EXTENSION_REGISTRY[only].variantTypeValue}'`
      )
    }
  }

  const joins = [...joinSet]
    .map((typeKey) => {
      const def = VARIANT_EXTENSION_REGISTRY[typeKey]
      return `LEFT JOIN ${def.table} ${def.joinAlias} ON ${def.joinAlias}.${def.variantIdColumn} = ${baseVariantAlias}.id`
    })
    .join('\n')

  return {
    joins,
    whereClause: whereFragments.join(' AND '),
    params,
    implicitTypeNarrowing: implicit,
    requiredJoinAliases: joinSet
  }
}

// ── Extension filter → conditions on a cohort carrier row ─────

export interface ExtensionCarrierConditions {
  /** Extension types with a filter; the summary row must be of the only one, if there is one. */
  types: ExtensionTypeKey[]
  /** Per type, one condition on the carrier row: its extension row passes every filter. */
  conditions: string[]
  /** Values of the `?` placeholders, in the order of `conditions`. */
  params: (string | number)[]
}

/**
 * Extension filters of the cohort listing. The summary has no variant id, so
 * they are conditions on a carrier row `carrierAlias` of `variants`
 * (shared/sql/cohort-carrier-filter-sql.ts). A blank filter adds nothing, and
 * its type does not count either. Operators match `buildExtensionJoinClauses`.
 */
export function buildExtensionCarrierConditions(
  columnFilters: ColumnFiltersParam,
  carrierAlias: string
): ExtensionCarrierConditions {
  const byType = new Map<ExtensionTypeKey, string[]>()
  const params: (string | number)[] = []
  // Grouped before they bind: the values follow the text order of the types.
  for (const typeKey of Object.keys(VARIANT_EXTENSION_REGISTRY) as ExtensionTypeKey[]) {
    for (const [key, filter] of Object.entries(columnFilters)) {
      const resolved = resolveExtensionColumnKey(key)
      if (resolved === null || resolved.typeKey !== typeKey) continue
      const column = `${resolved.def.joinAlias}.${resolved.column}`
      const clause = translateExtensionFilter(column, filter, params, isNumericKey(key))
      if (clause !== null) byType.set(typeKey, [...(byType.get(typeKey) ?? []), clause])
    }
  }
  const conditions = [...byType].map(([typeKey, clauses]) => {
    const { table, joinAlias, variantIdColumn } = VARIANT_EXTENSION_REGISTRY[typeKey]
    return `EXISTS (
          SELECT 1 FROM ${table} ${joinAlias}
          WHERE ${joinAlias}.${variantIdColumn} = ${carrierAlias}.id AND ${clauses.join(' AND ')}
        )`
  })
  return { types: [...byType.keys()], conditions, params }
}

/**
 * Translate a single extension ColumnFilter into a parameterized SQL fragment.
 *
 * Pushes parameter values into the shared `params` array. Returns the SQL
 * fragment or `null` when the filter should be dropped (empty IN, whitespace
 * LIKE, unsupported operator).
 *
 * NULL semantics for numeric ranges default to EXCLUDE NULLs (opposite of the
 * base-column path) because an extension row missing implies "variant is not
 * of this type". Callers can override via `includeEmpty: true`.
 */
function translateExtensionFilter(
  col: string,
  filter: ColumnFilter,
  params: (string | number)[],
  numeric: boolean
): string | null {
  return translateBareColumnFilter(col, filter, {
    dialect: 'sqlite',
    numericColumn: numeric,
    includeEmptyDefault: false,
    bind: (value) => {
      params.push(value as string | number)
      return '?'
    }
  })
}
