/**
 * The rules for filter presets, the same in both views. In each view
 *
 *   the applied filter = what the active presets set + what is set by hand.
 *
 * - Turning a preset on replaces only the fields that it sets.
 * - Turning it off gives each of these fields the value that the presets still
 *   active set, or else clears it. The annotation scope is never empty: it goes
 *   back to the one from before the presets.
 * - Editing a field by hand ends the active presets that set this field, and no
 *   others. Nothing else in the filter changes: the other fields of an ended
 *   preset now count as set by hand, also where an active preset sets them, too.
 */
import { createFilterState } from '../../../../shared/filters/filterDefaults'
import type { AnnotationScope } from '../../../../shared/types/annotations'
import type { FilterState } from '../../../../shared/types/filters'
import { DE_NOVO_FIELDS } from './presetApplication'

/** What each preset sets in the view at hand (`presetFieldsIn`), in the order of the list. */
export type PresetFields = ReadonlyMap<number, Partial<FilterState>>

export interface PresetState {
  /** The applied filter */
  filters: FilterState
  active: ReadonlySet<number>
  /** The annotation scope that the active presets replaced */
  scopeBefore: AnnotationScope
}

export type PresetAction =
  | { type: 'toggle'; id: number }
  /** `filters`: the filter after the edit */
  | { type: 'edit'; filters: FilterState }

export function isSameValue(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b)
  return a.length === b.length && a.every((item) => b.includes(item))
}

/** Several presets together: lists are joined, of single values the last one counts. */
export function mergePresetFields(parts: Iterable<Partial<FilterState>>): Partial<FilterState> {
  const merged: Record<string, unknown> = {}
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      const before = Array.isArray(merged[key]) ? (merged[key] as unknown[]) : []
      merged[key] = Array.isArray(value) ? [...new Set([...before, ...value])] : value
    }
  }
  return merged as Partial<FilterState>
}

const mergeActive = (presets: PresetFields, active: ReadonlySet<number>): Partial<FilterState> =>
  mergePresetFields([...presets].filter(([id]) => active.has(id)).map(([, fields]) => fields))

const keysOf = (fields: Partial<FilterState>): Array<keyof FilterState> =>
  Object.keys(fields) as Array<keyof FilterState>

/** Settings of a mode that is not selected are no filter the user can see: a preset does not bring them back. */
function withoutUnusedModeSettings(filters: FilterState): FilterState {
  const kept = { ...filters }
  const modes = filters.inheritanceModes
  if (!modes.includes('de_novo')) for (const key of DE_NOVO_FIELDS) kept[key] = null
  if (!modes.some((mode) => mode.includes('compound'))) kept.considerPhasing = false
  return kept
}

function toggle(before: PresetState, id: number, presets: PresetFields): PresetState {
  const own = presets.get(id) ?? {}
  const active = new Set(before.active)
  if (!active.delete(id)) active.add(id)

  const hadScope = mergeActive(presets, before.active).annotationScope !== undefined
  const scopeBefore = hadScope ? before.scopeBefore : before.filters.annotationScope
  const values = {
    ...createFilterState({ annotationScope: scopeBefore }),
    ...mergeActive(presets, active)
  }
  const filters =
    own.inheritanceModes === undefined
      ? { ...before.filters }
      : withoutUnusedModeSettings(before.filters)
  for (const key of keysOf(own)) Object.assign(filters, { [key]: values[key] })
  return { filters, active, scopeBefore }
}

function edit(before: PresetState, filters: FilterState, presets: PresetFields): PresetState {
  const set = mergeActive(presets, before.active)
  const edited = keysOf(set).filter(
    (key) => !isSameValue(filters[key], before.filters[key]) && !isSameValue(filters[key], set[key])
  )
  const active = [...before.active].filter((id) => {
    const own = presets.get(id) ?? {}
    return edited.every((key) => own[key] === undefined)
  })
  return { ...before, filters, active: new Set(active) }
}

export function nextPresetState(
  before: PresetState,
  action: PresetAction,
  presets: PresetFields
): PresetState {
  return action.type === 'toggle'
    ? toggle(before, action.id, presets)
    : edit(before, action.filters, presets)
}
