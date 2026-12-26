/**
 * Case-view filters on custom VCF INFO values (`info.<KEY>`, issue #538).
 *
 * INFO fields VarLens does not map to a column are kept as raw strings in the
 * `variants.info_json` object (`src/main/import/vcf/info-field-registry.ts`):
 * `{"DP":"35","TAGS":"a,b","FLAG":""}`. The header's Type/Number is kept only
 * in the case field dictionary, for autocomplete hints (`case-info-fields.ts`);
 * the filter does not use it, so a value's type is decided per row, the same
 * way on both backends:
 *
 * - **missing**: the key is absent or holds the VCF missing value `.`
 *   (`is_null`); a Flag is stored as `''` and counts as present.
 * - **numeric scalar**: a JSON number of at most 64 characters with an
 *   exponent of at most three digits. Only these rows take part in numeric
 *   comparisons — text, lists (`1,2`), flags and missing values never match
 *   `<`/`>` and are never coerced (no `'abc'` → 0, no string ordering).
 * - `=` / `in` match the exact stored text, or — for a numeric filter value —
 *   a numerically equal scalar (`=:0` matches `0` and `0.0`, never `.`).
 *   `!=` is their negation over rows that hold a value.
 *
 * The key is validated against the VCF INFO ID grammar and bound as a
 * parameter like every value. Lists (Number != 1) cannot be compared
 * element-wise yet, so a list-shaped filter value is rejected.
 *
 * A cohort search reads the value of millions of rows, and most do not match. So a quick
 * check with one look at the JSON comes first, and the exact one decides about what is left
 * (`quickly`). It must never drop a row that the exact one keeps.
 *
 * Row-side twin (the shortlist rule evaluator): `info-value.ts`.
 */
import type { ColumnFilter } from '../types/column-filters'

export const INFO_FIELD_PREFIX = 'info.'

/** VCF 4.3 INFO ID grammar (`1000G` is its one historical exception), capped at 64. */
const INFO_KEY_RE = /^(?:[A-Za-z_][0-9A-Za-z_.]{0,63}|1000G)$/

/** The INFO key of an `info.<KEY>` filter column, or null for any other column. */
export function infoFieldKey(column: string): string | null {
  return column.startsWith(INFO_FIELD_PREFIX) ? column.slice(INFO_FIELD_PREFIX.length) : null
}

export function isValidInfoKey(key: string): boolean {
  return INFO_KEY_RE.test(key)
}

/** A finite number as both backends bind it; blank text is not a number. */
function numericValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/** A plain decimal that every database reads as the same double. */
const isShortNumber = (value: string): boolean => /^-?[0-9]{1,9}(\.[0-9]{1,5})?$/.test(value)

const RANGE_OPERATORS = new Set(['<', '>', '<=', '>='])

/** Why an `info.<KEY>` filter cannot run, or null when it can. */
export function infoFieldFilterProblem(column: string, filter: ColumnFilter): string | null {
  const key = infoFieldKey(column) ?? ''
  if (!isValidInfoKey(key)) return `"${key}" is not a valid INFO field name`
  const values = Array.isArray(filter.value) ? filter.value : [filter.value]
  if (RANGE_OPERATORS.has(filter.operator) && numericValue(filter.value) === null) {
    return `INFO field ${key}: '${filter.operator}' needs a number, got ${JSON.stringify(filter.value)}`
  }
  if (filter.operator === 'between') {
    if (
      !Array.isArray(filter.value) ||
      filter.value.length !== 2 ||
      numericValue(filter.value[0]) === null ||
      numericValue(filter.value[1]) === null
    ) {
      return `INFO field ${key}: 'between' needs two numbers, got ${JSON.stringify(filter.value)}`
    }
  }
  if (filter.operator === 'like' && Array.isArray(filter.value)) {
    return `INFO field ${key}: 'like' needs a single text value, got ${JSON.stringify(filter.value)}`
  }
  if (filter.operator !== 'like' && values.some((v) => typeof v === 'string' && v.includes(','))) {
    return `INFO field ${key}: list values (Number other than 1) cannot be filtered yet`
  }
  return null
}

export interface InfoFieldSqlTarget {
  dialect: 'sqlite' | 'postgres'
  /** Internal column reference holding the INFO JSON text, e.g. `variants.info_json`. */
  infoJson: string
  /** Binds a value and returns its placeholder; called once per occurrence, in text order. */
  bind: (value: string | number) => string
}

// JSON-number shape for PostgreSQL, matching SQLite's json_valid + json_type check.
const PG_NUMERIC_RE = `'^[ \\t\\n\\r]*-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][-+]?[0-9]{1,3})?[ \\t\\n\\r]*$'`

/**
 * `value` a little up or down, as jsonpath rounds a double to 15 digits. Null near the ends
 * of what a double holds, where that is not enough.
 */
function pgBound(value: number, direction: -1 | 1): string | null {
  if (value !== 0 && Math.abs(value) < 1e-290) return null
  const bound = value + direction * Math.abs(value) * 1e-12
  return Number.isFinite(bound) ? `(${bound})` : null
}

/**
 * PostgreSQL: a jsonpath that is false when the value is a number outside of `ranges`. Each
 * `->>` parses the whole INFO of the row; this does so once. It is unknown, and the exact
 * check decides, for a text and for an exponent that no double has.
 */
function pgQuickPath(
  key: string,
  ranges: ReadonlyArray<[number | null, number | null]>
): string | null {
  const tests = ranges.map(([low, high]) => {
    const from = low === null ? '' : pgBound(low, -1)
    const to = high === null ? '' : pgBound(high, 1)
    if (from === null || to === null) return null
    return [from && `@ >= ${from}`, to && `@ <= ${to}`].filter(Boolean).join(' && ')
  })
  if (tests.includes(null)) return null
  const test = tests.map((range) => `(${range})`).join(' || ')
  return `exists($.${JSON.stringify(key)}.double() ? (${test}))`
}

/**
 * SQL predicate for one `info.<KEY>` filter (validated with
 * {@link infoFieldFilterProblem} first), or null when it filters nothing.
 */
export function infoFieldFilterSql(
  key: string,
  filter: ColumnFilter,
  target: InfoFieldSqlTarget
): string | null {
  const { dialect, infoJson, bind } = target
  const sqlite = dialect === 'sqlite'
  // A fresh bind per occurrence: SQLite placeholders are positional.
  const x = (): string =>
    sqlite
      ? `json_extract(${infoJson}, ${bind(`$."${key}"`)})`
      : `(${infoJson}::jsonb ->> ${bind(key)}::text)`
  // CASE, not AND: neither engine promises to evaluate the guard before the cast.
  const num = (): string => {
    if (!sqlite) {
      const v = x()
      return `(CASE WHEN char_length(${v}) <= 64 AND ${v} ~ ${PG_NUMERIC_RE} THEN ${v}::numeric END)`
    }
    return `(CASE WHEN json_valid(${x()}) THEN CASE WHEN json_type(${x()}) IN ('integer', 'real') AND length(${x()}) <= 64 AND ${x()} NOT GLOB '*[eE]*[0-9][0-9][0-9][0-9]*' THEN CAST(${x()} AS REAL) END END)`
  }
  const bindNum = (n: number): string => (sqlite ? bind(n) : `${bind(n)}::numeric`)
  /** The number itself wherever `num` is not null, and something else in any other row. */
  const asReal = (): string => `CAST(${x()} AS REAL)`
  const quickly = (
    ranges: ReadonlyArray<[number | null, number | null]>,
    exact: () => string
  ): string => {
    const path = pgQuickPath(key, ranges)
    if (path === null) return exact()
    return `((${infoJson}::jsonb @@ ${bind(path)}::jsonpath) IS NOT FALSE AND ${exact()})`
  }
  const present = (): string => `COALESCE(${x()}, '.') <> '.'`

  const { operator, value } = filter
  const values = (Array.isArray(value) ? value : [value]).map(String)
  const nums = values.map(numericValue).filter((n): n is number => n !== null)
  const equals = (): string | null => {
    if (values.length === 0) return null
    const sameText = (): string => `${x()} IN (${values.map((v) => bind(v)).join(', ')})`
    const listed = (): string => nums.map(bindNum).join(', ')
    if (nums.length === 0) return sameText()
    if (sqlite) {
      const sameNumber = (): string => `${asReal()} IN (${listed()})`
      // Then the same text is the same number, and most rows need a single look.
      return values.every(isShortNumber)
        ? `(${sameNumber()} AND (${sameText()} OR ${num()} IN (${listed()})))`
        : `(${sameText()} OR (${sameNumber()} AND ${num()} IN (${listed()})))`
    }
    const exact = (): string => `(${sameText()} OR ${num()} IN (${listed()}))`
    // A text that is no number is for the exact check alone.
    if (nums.length < values.length) return exact()
    return quickly(
      nums.map((n) => [n, n]),
      exact
    )
  }

  switch (operator) {
    case 'is_null':
      return `NOT (${present()})`
    case 'not_null':
      return present()
    case 'like': {
      if (values.length === 0 || values[0].trim() === '') return null
      const value = x() // binds in text order: SQLite placeholders are positional
      const pattern = bind(`%${values[0].replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
      return sqlite
        ? `${value} LIKE ${pattern} ESCAPE '\\' COLLATE NOCASE`
        : `${value} ILIKE ${pattern} ESCAPE '\\'`
    }
    case '=':
    case 'in':
      return equals()
    case '!=': {
      if (values.length === 0) return null
      const hasValue = present() // before equals(): binds must follow text order
      return `(${hasValue} AND NOT COALESCE(${equals()}, FALSE))`
    }
    case 'between': {
      if (nums.length < 2) return null
      const [low, high] = nums
      if (sqlite) {
        return `(${asReal()} BETWEEN ${bind(low)} AND ${bind(high)} AND ${num()} BETWEEN ${bind(low)} AND ${bind(high)})`
      }
      return quickly([[low, high]], () => {
        return `(${num()} >= ${bindNum(low)} AND ${num()} <= ${bindNum(high)})`
      })
    }
    default: {
      // Range: validated to carry a number.
      const exact = (): string => `${num()} ${operator} ${bindNum(nums[0])}`
      if (sqlite) return `(${asReal()} ${operator} ${bind(nums[0])} AND ${exact()})`
      const [n] = nums
      return quickly([operator.startsWith('<') ? [null, n] : [n, null]], exact)
    }
  }
}
