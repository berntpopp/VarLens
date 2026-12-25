/**
 * Compares what a caller has seen (`ExpectedValues`) with what is stored.
 * Both backends call this inside the transaction that then writes.
 */
import type { ExpectedValues, ExpectedValuesByVariant } from '../../shared/types/expected-values'
import { normalizeAcmgClassification } from '../../shared/utils/acmg'
import { StoredValueChangedError } from '../database/errors'
import { InvalidParametersError } from '../ipc/errors'

type Values = Record<string, unknown>

const isRecord = (value: unknown): value is Values => value !== null && typeof value === 'object'

/** An object with its keys in order; what is null or missing means the same. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => value[key] !== null && value[key] !== undefined)
      .sort()
      .map((key) => [key, sorted(value[key])])
  )
}

/**
 * One text for all forms of a value: an empty text is no value, a number may
 * come as text (a form field), and the entries of a list have no order.
 */
function canonical(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value.trim() || null
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (Array.isArray(value)) {
    const entries = new Set(value.map((entry) => JSON.stringify(sorted(entry))))
    return JSON.stringify([...entries].sort())
  }
  return isRecord(value) ? JSON.stringify(sorted(value)) : String(value)
}

/** Two fields have several texts with one meaning: names of a class, forms of its evidence. */
function meaning(field: string, value: unknown): unknown {
  if (typeof value !== 'string') return value
  if (field === 'acmg_classification') return normalizeAcmgClassification(value) ?? value
  if (field !== 'acmg_evidence') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** The fields that hold neither an expected value nor the new one. */
function changedFields(expected: ExpectedValues, stored: Values, next: Values): string[] {
  return Object.entries(expected).flatMap(([field, seen]) => {
    if (seen === undefined) return []
    // Not compared is not guarded: the caller must not believe it was.
    if (!(field in stored)) throw new InvalidParametersError(`Cannot compare the field ${field}`)
    const form = (value: unknown): string | null => canonical(meaning(field, value))
    const now = form(stored[field])
    if (field in next && form(next[field]) === now) return []
    return seen.some((value) => form(value) === now) ? [] : [field]
  })
}

const fieldsOf = (expected: ExpectedValues, stored: Values): Values =>
  Object.fromEntries(Object.keys(expected).map((field) => [field, stored[field] ?? null]))

/** Throws unless every expected field holds a value the caller has seen, or the new one. */
export function assertExpectedValues(
  expected: ExpectedValues | undefined,
  stored: Values,
  next: object = {}
): void {
  if (expected === undefined) return
  const changed = changedFields(expected, stored, next as Values)
  if (changed.length > 0) {
    throw new StoredValueChangedError({ stored: fieldsOf(expected, stored), changed })
  }
}

/** The same for the rows of a bulk change: one changed row refuses all of them. */
export function assertExpectedByVariant(
  expected: ExpectedValuesByVariant | undefined,
  storedOf: (variantId: number) => Values,
  next: object
): void {
  if (expected === undefined) return
  const conflicts = Object.entries(expected).flatMap(([variantId, values]) => {
    const stored = storedOf(Number(variantId))
    const isChanged = changedFields(values, stored, next as Values).length > 0
    return isChanged ? [[variantId, fieldsOf(values, stored)] as const] : []
  })
  if (conflicts.length > 0) {
    throw new StoredValueChangedError({
      stored: Object.fromEntries(conflicts),
      changed: conflicts.map(([variantId]) => variantId)
    })
  }
}

/** The comparable fields of an annotation row; null: nothing is stored. */
export const annotationValues = (row: object | null): Values => ({
  global_comment: null,
  per_case_comment: null,
  acmg_classification: null,
  acmg_evidence: null,
  ...row,
  starred: (row as Values | null)?.starred ?? 0
})
