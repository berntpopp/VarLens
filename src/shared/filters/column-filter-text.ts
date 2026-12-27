/** Column filters in words, for the export info sheet and the burden settings. */
import { findColumn } from '../dsl/column-registry'
import type { ColumnFilter, ColumnFiltersParam } from '../types/column-filters'

function describeColumnFilter(key: string, filter: ColumnFilter): string | null {
  const { operator, value } = filter
  if (operator === 'is_null') return 'has no value'
  if (operator === 'not_null') return 'has a value'
  if (operator === 'in') {
    if (!Array.isArray(value)) return `= ${value}`
    return value.length > 0 ? `one of ${value.join(', ')}` : null
  }
  if (operator === 'like') return String(value).trim() === '' ? null : `contains ${value}`
  if (operator === '=' || operator === '!=') return `${operator} ${value}`
  const range =
    operator === 'between' && Array.isArray(value)
      ? `between ${value[0]} and ${value[1]}`
      : `${operator} ${value}`
  // The query builders keep rows without a value in a range on a base column
  // and drop them on an extension or INFO column, unless the filter says so.
  const keepsEmpty = filter.includeEmpty ?? !key.includes('.')
  return keepsEmpty ? `${range} (or no value)` : range
}

/** Label and restriction of every column filter that restricts the rows. */
export function describeColumnFilters(
  filters: ColumnFiltersParam | null | undefined
): Array<[label: string, text: string]> {
  return Object.entries(filters ?? {}).flatMap(([key, filter]): Array<[string, string]> => {
    const text = describeColumnFilter(key, filter)
    return text === null ? [] : [[findColumn(key, 'cohort')?.label ?? key, text]]
  })
}
