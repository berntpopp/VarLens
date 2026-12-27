/**
 * Preset → filter state → serialized IPC params, for the internal cohort
 * frequency threshold (`maxInternalAf` / `max_internal_af`) — issue #123.
 *
 * Both views apply presets by the same rules (`presetRules.ts`); every behaviour
 * is asserted for both so that they cannot drift.
 */

import { describe, it, expect } from 'vitest'
import type { FilterState } from '../../../../src/shared/types/filters'
import {
  presetJsonToSave,
  readPresetFilterJson
} from '../../../../src/renderer/src/utils/filters/presetApplication'
import { createFilterState } from '../../../../src/shared/filters/filterDefaults'
import {
  buildCohortFilterParams,
  buildFilterIpcParams,
  buildVariantFilterFromState
} from '../../../../src/renderer/src/utils/filters/filterSerialization'
import { presetView } from '../../helpers/preset-view'

const RARE_WITH_INTERNAL: Partial<FilterState> = { maxGnomadAf: 0.01, maxInternalAf: 0.01 }

describe.each(['case', 'cohort'] as const)(
  'preset internal-frequency threshold — %s view',
  (name) => {
    const makeView = () => presetView(name)

    it('applies maxInternalAf alongside maxGnomadAf', () => {
      const view = makeView()

      view.turnOn(RARE_WITH_INTERNAL)

      expect(view.filters().maxGnomadAf).toBe(0.01)
      expect(view.filters().maxInternalAf).toBe(0.01)
    })

    it('serializes the applied threshold as max_internal_af', () => {
      const view = makeView()

      view.turnOn(RARE_WITH_INTERNAL)

      expect(buildFilterIpcParams(view.filters())).toMatchObject({
        gnomad_af_max: 0.01,
        max_internal_af: 0.01
      })
      expect(buildVariantFilterFromState(view.filters(), [])).toMatchObject({
        gnomad_af_max: 0.01,
        max_internal_af: 0.01
      })
    })

    it('clears maxInternalAf when the preset is toggled off', () => {
      const view = makeView()
      view.turnOn(RARE_WITH_INTERNAL)

      view.turnOff()

      expect(view.filters().maxInternalAf).toBeNull()
      expect(buildFilterIpcParams(view.filters()).max_internal_af).toBeUndefined()
    })

    it('leaves maxInternalAf unset for a preset that only sets gnomAD AF', () => {
      const view = makeView()

      view.turnOn({ maxGnomadAf: 0.01 })

      expect(view.filters().maxGnomadAf).toBe(0.01)
      expect(view.filters().maxInternalAf).toBeNull()
      expect(buildFilterIpcParams(view.filters()).max_internal_af).toBeUndefined()
    })

    // A preset must not widen the list by a filter the user did not touch.
    it('leaves every filter set by hand that no preset sets', () => {
      const view = makeView()
      const byHand: Partial<FilterState> = {
        tagIds: [3],
        inheritanceModes: ['de_novo', 'compound_het'],
        analysisGroupId: 1,
        considerPhasing: true,
        deNovoMinGq: 20,
        minCadd: 25,
        consequences: ['HIGH'],
        funcs: ['stop_gained'],
        clinvars: ['Pathogenic'],
        starredOnly: true,
        hasCommentOnly: true,
        acmgClassifications: ['Pathogenic'],
        maxCarriers: 3,
        minCarriers: 2
      }
      view.edit(byHand)

      view.turnOn({ maxGnomadAf: 0.01 })
      expect(view.filters()).toMatchObject({ ...byHand, maxGnomadAf: 0.01 })
      view.turnOff()
      expect(view.filters()).toMatchObject({ ...byHand, maxGnomadAf: null })
    })

    it('replaces a filter set by hand only by a value of its own', () => {
      const view = makeView()
      view.edit({ tagIds: [3], consequences: ['LOW'] })
      view.turnOn({ tagIds: [7], consequences: ['HIGH'] })
      expect(view.filters()).toMatchObject({ tagIds: [7], consequences: ['HIGH'] })
      view.turnOff()
      expect(view.filters()).toMatchObject({ tagIds: [], consequences: [] })
    })

    it('does not bring back thresholds of a de novo filter that is off', () => {
      const view = makeView()
      view.edit({ deNovoMinGq: 20 })
      view.turnOn({ inheritanceModes: ['de_novo'] })
      expect(view.filters().deNovoMinGq).toBeNull()
    })

    it('ends once the user changes the internal threshold', () => {
      const view = makeView()
      view.turnOn(RARE_WITH_INTERNAL)
      expect(view.edit({ minCadd: 10 })).toBe(true)
      expect(view.edit({ maxInternalAf: 0.05 })).toBe(false)
    })

    it('does not end by the internal threshold when it never set it', () => {
      const view = makeView()
      view.turnOn({ maxGnomadAf: 0.01 })
      expect(view.edit({ maxInternalAf: 0.05 })).toBe(true)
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

  it('round-trips through a preset in the case and the cohort view', () => {
    const saved = presetJsonToSave(
      createFilterState({ maxGnomadAf: 0.001, starredOnly: true, minCarriers: 2 }),
      ['HIGH', 'MODERATE'],
      'case'
    )
    const both = { maxGnomadAf: 0.001, starredOnly: true, consequences: ['HIGH', 'MODERATE'] }

    const inCase = presetView('case')
    inCase.turnOn(saved)
    expect(inCase.filters()).toMatchObject({ ...both, minCarriers: null })

    const inCohort = presetView('cohort')
    inCohort.turnOn(saved)
    expect(inCohort.filters()).toMatchObject({ ...both, minCarriers: 2 })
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
    const view = presetView('cohort')
    view.turnOn(saved)

    expect(buildCohortFilterParams(view.filters(), [])).toEqual({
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
    const own = createFilterState({ analysisGroupId: 3, annotationScope: 'all' })
    const view = presetView('case', own)
    view.turnOn({
      tagIds: [7],
      inheritanceModes: ['de_novo'],
      deNovoMinGq: 30,
      starredOnly: true,
      annotationScope: 'case',
      analysisGroupId: 8
    })
    expect(view.filters()).toMatchObject({ tagIds: [7], annotationScope: 'all' })
    expect(view.filters().analysisGroupId).toBe(3)
    view.turnOff()
    expect(view.filters()).toEqual(own)
  })

  it.each([
    ['tagIds', [7]],
    ['inheritanceModes', ['de_novo']],
    ['annotationScope', 'all'],
    ['deNovoMinGq', 20]
  ])('a change of %s ends the preset', (field, value) => {
    const view = presetView('cohort')
    view.turnOn(presetJsonToSave(CASE_STATE, [], 'case'))
    expect(view.edit({ analysisGroupId: 8 })).toBe(true)
    expect(view.edit({ [field]: value })).toBe(false)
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
