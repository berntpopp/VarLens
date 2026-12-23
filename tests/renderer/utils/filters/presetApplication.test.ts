/**
 * Preset → filter state → serialized IPC params, for the internal cohort
 * frequency threshold (`maxInternalAf` / `max_internal_af`) — issue #123.
 *
 * Both views apply presets through the same `applyPresetStateToFilters`
 * helper: the case view writes straight into its FilterState, the cohort view
 * additionally redirects consequences and owns `minCarriers`. Every behaviour
 * is asserted for both shapes so the two surfaces cannot drift.
 */

import { describe, it, expect } from 'vitest'
import { ref } from 'vue'
import type { Ref } from 'vue'
import type { FilterState } from '../../../../src/shared/types/filters'
import {
  applyPresetStateToFilters,
  isPresetDiverged,
  presetJsonToSave,
  readPresetFilterJson
} from '../../../../src/renderer/src/utils/filters/presetApplication'
import {
  createFilterState,
  createViewFilterState
} from '../../../../src/shared/filters/filterDefaults'
import {
  buildCohortFilterParams,
  buildFilterIpcParams,
  buildVariantFilterFromState
} from '../../../../src/renderer/src/utils/filters/filterSerialization'

const RARE_WITH_INTERNAL: Partial<FilterState> = { maxGnomadAf: 0.01, maxInternalAf: 0.01 }

interface View {
  name: 'case' | 'cohort'
  filters: Ref<FilterState>
  impact: Ref<string[]>
  apply(presetState: Partial<FilterState>): void
  diverged(presetFilterJson: Partial<FilterState>): boolean
}

function caseView(): View {
  const filters = ref<FilterState>(createFilterState())
  const impact = ref<string[]>([])
  let previousState: Partial<FilterState> = {}
  return {
    name: 'case',
    filters,
    impact,
    apply: (presetState) => {
      applyPresetStateToFilters({ filters, presetState, previousState, consequencesTarget: impact })
      previousState = presetState
    },
    diverged: (presetFilterJson) => isPresetDiverged({ filters: filters.value, presetFilterJson })
  }
}

function cohortView(): View {
  const filters = ref<FilterState>(createFilterState())
  const impact = ref<string[]>([])
  let previousState: Partial<FilterState> = {}
  return {
    name: 'cohort',
    filters,
    impact,
    apply: (presetState) => {
      applyPresetStateToFilters({
        filters,
        presetState,
        previousState,
        consequencesTarget: impact,
        includeCohortFields: true
      })
      previousState = presetState
    },
    diverged: (presetFilterJson) =>
      isPresetDiverged({
        filters: filters.value,
        presetFilterJson,
        consequencesValue: impact.value
      })
  }
}

describe.each([['case', caseView] as const, ['cohort', cohortView] as const])(
  'preset internal-frequency threshold — %s view',
  (_name, makeView) => {
    it('applies maxInternalAf alongside maxGnomadAf', () => {
      const view = makeView()

      view.apply(RARE_WITH_INTERNAL)

      expect(view.filters.value.maxGnomadAf).toBe(0.01)
      expect(view.filters.value.maxInternalAf).toBe(0.01)
    })

    it('serializes the applied threshold as max_internal_af', () => {
      const view = makeView()

      view.apply(RARE_WITH_INTERNAL)

      expect(buildFilterIpcParams(view.filters.value)).toMatchObject({
        gnomad_af_max: 0.01,
        max_internal_af: 0.01
      })
      expect(buildVariantFilterFromState(view.filters.value, view.impact.value)).toMatchObject({
        gnomad_af_max: 0.01,
        max_internal_af: 0.01
      })
    })

    it('clears maxInternalAf when the preset is toggled off', () => {
      const view = makeView()
      view.apply(RARE_WITH_INTERNAL)

      view.apply({})

      expect(view.filters.value.maxInternalAf).toBeNull()
      expect(buildFilterIpcParams(view.filters.value).max_internal_af).toBeUndefined()
    })

    it('leaves maxInternalAf unset for a preset that only sets gnomAD AF', () => {
      const view = makeView()

      view.apply({ maxGnomadAf: 0.01 })

      expect(view.filters.value.maxGnomadAf).toBe(0.01)
      expect(view.filters.value.maxInternalAf).toBeNull()
      expect(buildFilterIpcParams(view.filters.value).max_internal_af).toBeUndefined()
    })

    // A preset must not widen the list by a filter the user did not touch.
    it('leaves every filter set by hand that no preset sets', () => {
      const view = makeView()
      const byHand = {
        tagIds: [3],
        inheritanceModes: ['de_novo', 'compound_het'],
        analysisGroupId: 1,
        considerPhasing: true,
        deNovoMinGq: 20,
        minCadd: 25,
        funcs: ['stop_gained'],
        clinvars: ['Pathogenic'],
        starredOnly: true,
        hasCommentOnly: true,
        acmgClassifications: ['Pathogenic'],
        maxCarriers: 3,
        minCarriers: 2
      }
      Object.assign(view.filters.value, structuredClone(byHand))
      view.impact.value = ['HIGH']

      view.apply({ maxGnomadAf: 0.01 })
      expect(view.filters.value).toMatchObject({ ...byHand, maxGnomadAf: 0.01 })
      view.apply({})
      expect(view.filters.value).toMatchObject({ ...byHand, maxGnomadAf: null })
      expect(view.impact.value).toEqual(['HIGH'])
    })

    it('replaces a filter set by hand only by a value of its own', () => {
      const view = makeView()
      view.filters.value.tagIds = [3]
      view.impact.value = ['LOW']
      view.apply({ tagIds: [7], consequences: ['HIGH'] })
      expect([view.filters.value.tagIds, view.impact.value]).toEqual([[7], ['HIGH']])
      view.apply({})
      expect([view.filters.value.tagIds, view.impact.value]).toEqual([[], []])
    })

    it('does not bring back thresholds of a de novo filter that is off', () => {
      const view = makeView()
      view.filters.value.deNovoMinGq = 20
      view.apply({ inheritanceModes: ['de_novo'] })
      expect(view.filters.value.deNovoMinGq).toBeNull()
    })

    it('reports divergence once the user changes the internal threshold', () => {
      const view = makeView()
      view.apply(RARE_WITH_INTERNAL)
      expect(view.diverged(RARE_WITH_INTERNAL)).toBe(false)

      view.filters.value.maxInternalAf = 0.05
      expect(view.diverged(RARE_WITH_INTERNAL)).toBe(true)
    })

    it('does not treat maxInternalAf as divergence for presets that never set it', () => {
      const view = makeView()
      view.apply({ maxGnomadAf: 0.01 })

      view.filters.value.maxInternalAf = 0.05
      expect(view.diverged({ maxGnomadAf: 0.01 })).toBe(false)
    })
  }
)

// #504: a preset saves exactly what applying it restores
describe('presetJsonToSave', () => {
  it('keeps only the set preset fields and saves the impact chips as consequences', () => {
    const filters = createFilterState({
      minCadd: 20,
      clinvars: ['Pathogenic'],
      activePanelIds: [3],
      searchQuery: 'BRCA1'
    })

    expect(presetJsonToSave(filters, ['HIGH'], 'case')).toEqual({
      minCadd: 20,
      clinvars: ['Pathogenic'],
      consequences: ['HIGH']
    })
  })

  it('round-trips through applyPresetStateToFilters in the case and the cohort view', () => {
    const saved = presetJsonToSave(
      createFilterState({ maxGnomadAf: 0.001, starredOnly: true, minCarriers: 2 }),
      ['HIGH', 'MODERATE'],
      'case'
    )

    const caseFilters = ref(createFilterState())
    applyPresetStateToFilters({ filters: caseFilters, presetState: saved })
    expect(caseFilters.value).toMatchObject({
      maxGnomadAf: 0.001,
      starredOnly: true,
      consequences: ['HIGH', 'MODERATE']
    })

    const cohortFilters = ref(createFilterState())
    const impact = ref<string[]>([])
    applyPresetStateToFilters({
      filters: cohortFilters,
      presetState: saved,
      consequencesTarget: impact,
      includeCohortFields: true
    })
    expect(cohortFilters.value).toMatchObject({ maxGnomadAf: 0.001, minCarriers: 2 })
    expect(impact.value).toEqual(['HIGH', 'MODERATE'])
  })
})

describe('presets with filters on what a case has', () => {
  const CASE_STATE = createFilterState({
    tagIds: [7, 9],
    hasCommentOnly: true,
    acmgClassifications: ['Pathogenic'],
    inheritanceModes: ['de_novo', 'compound_het'],
    analysisGroupId: 3,
    considerPhasing: true,
    deNovoMinGq: 30,
    deNovoMaxParentAb: 0.05
  })

  it('filters the cohort like the case it was saved in, for any family', () => {
    const saved = presetJsonToSave(CASE_STATE, ['HIGH'], 'case')
    const filters = ref(createViewFilterState('cohort'))
    const impact = ref<string[]>([])
    applyPresetStateToFilters({
      filters,
      presetState: saved,
      consequencesTarget: impact,
      includeCohortFields: true
    })

    expect(buildCohortFilterParams(filters.value, impact.value)).toEqual({
      consequences: ['HIGH'],
      tag_ids: [7, 9],
      has_comment: true,
      acmg_classifications: ['Pathogenic'],
      // The case view's default. The cohort view starts with another one.
      annotation_scope: 'case',
      inheritance_modes: ['de_novo', 'compound_het'],
      de_novo_min_gq: 30,
      de_novo_max_parent_ab: 0.05
    })
  })

  it('keeps the family of a preset saved in the cohort view only', () => {
    expect(presetJsonToSave(CASE_STATE, [], 'case').analysisGroupId).toBeUndefined()
    expect(presetJsonToSave(CASE_STATE, [], 'cohort').analysisGroupId).toBe(3)
    // A genotype mode is judged without a family.
    const solo = createFilterState({ inheritanceModes: ['homozygous'], analysisGroupId: 3 })
    expect(presetJsonToSave(solo, [], 'cohort')).toEqual({ inheritanceModes: ['homozygous'] })
  })

  it('ends with the preset, but leaves the family of the case and the scope alone', () => {
    const filters = ref(createFilterState({ analysisGroupId: 3, annotationScope: 'all' }))
    const presetState = { tagIds: [7], inheritanceModes: ['de_novo'], deNovoMinGq: 30 }
    applyPresetStateToFilters({ filters, presetState })
    applyPresetStateToFilters({ filters, presetState: {}, previousState: presetState })
    expect(filters.value).toEqual(createFilterState({ analysisGroupId: 3, annotationScope: 'all' }))
  })

  it.each([
    ['tagIds', [7]],
    ['inheritanceModes', ['de_novo']],
    ['annotationScope', 'all'],
    ['deNovoMinGq', 20]
  ])('a change of %s ends the preset', (field, value) => {
    const saved = presetJsonToSave(CASE_STATE, [], 'case')
    const filters = createFilterState({ ...CASE_STATE, analysisGroupId: 8 })
    expect(isPresetDiverged({ filters, presetFilterJson: saved })).toBe(false)
    const changed = createFilterState({ ...filters, [field]: value })
    expect(isPresetDiverged({ filters: changed, presetFilterJson: saved })).toBe(true)
  })

  it('takes neither a default scope nor a family from a full state saved before #504', () => {
    const old = createFilterState({
      starredOnly: true,
      inheritanceModes: ['de_novo'],
      analysisGroupId: 3
    })
    expect(readPresetFilterJson(old)).toEqual({
      starredOnly: true,
      inheritanceModes: ['de_novo']
    })
    expect(readPresetFilterJson({ ...old, annotationScope: 'all' }).annotationScope).toBe('all')
  })
})
