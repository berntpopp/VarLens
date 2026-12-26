/**
 * How the PostgreSQL repositories read driver values: `int8` and `numeric`
 * arrive as strings, and flags are integers in some tables and booleans in
 * others. One module, so no repository accepts a different set of values.
 */
import type { QueryResult } from 'pg'

export type Row = Record<string, unknown>

export function toNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') return Number(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  return 0
}

export function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const numberValue = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numberValue) ? numberValue : null
}

export function toNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

export function toBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 1
  if (typeof value === 'bigint') return value === 1n
  if (typeof value === 'string') return ['t', 'true', '1'].includes(value.trim().toLowerCase())
  return false
}

export function toNullableBoolean(value: unknown): boolean | null {
  return value === null || value === undefined ? null : toBoolean(value)
}

/**
 * For `updated_at`: the given time, but later than the stored one in any case.
 * So two changes within one millisecond differ.
 */
export const laterStampSql = (parameter: string): string =>
  `GREATEST(${parameter}::bigint, updated_at + 1)`

export function isNonEmptyArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
  )
}

/** The row with its `integerFields` as numbers. */
export function normalizeRow(row: Row, integerFields: ReadonlySet<string>): Row {
  const normalized: Row = { ...row }
  for (const field of integerFields) {
    const value = normalized[field]
    if (typeof value === 'string') normalized[field] = Number(value)
  }
  return normalized
}

/** Readers for a repository whose queries share one set of integer columns. */
export function rowReaders(integerFields: ReadonlySet<string>): {
  firstNormalized: <T = Row>(result: QueryResult<Row>) => T | null
  allNormalized: <T = Row>(result: QueryResult<Row>) => T[]
} {
  return {
    firstNormalized: <T>(result: QueryResult<Row>) => {
      const row = result.rows[0]
      return row === undefined ? null : (normalizeRow(row, integerFields) as T)
    },
    allNormalized: <T>(result: QueryResult<Row>) =>
      result.rows.map((row) => normalizeRow(row, integerFields) as T)
  }
}
