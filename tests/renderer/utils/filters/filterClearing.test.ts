import { describe, it, expect } from 'vitest'
import { clearFilter } from '../../../../src/renderer/src/utils/filters/filterClearing'
import { FILTER_DEFAULTS } from '../../../../src/renderer/src/utils/filters/filterDefaults'

describe('clearFilter', () => {
  // --- Internal AF clearing ---

  describe('internal-frequency', () => {
    it('returns maxInternalAf reset to default', () => {
      const result = clearFilter('internal-frequency')
      expect(result).toEqual({ maxInternalAf: null })
    })
  })

  // --- Inheritance clearing ---

  describe('inheritance', () => {
    it('returns all inheritance fields reset to defaults', () => {
      const result = clearFilter('inheritance')
      expect(result).toEqual({
        inheritanceModes: [],
        analysisGroupId: null,
        considerPhasing: false,
        deNovoMinGq: null,
        deNovoMinDp: null,
        deNovoMinAb: null,
        deNovoMaxParentAb: null
      })
    })

    it('returns fresh array (not the frozen default)', () => {
      const result = clearFilter('inheritance')
      expect(result.inheritanceModes).not.toBe(FILTER_DEFAULTS.inheritanceModes)
      expect(result.inheritanceModes).toEqual([])
    })
  })

  // --- Existing filter IDs still work ---

  describe('existing filters still work', () => {
    it('clears search', () => {
      expect(clearFilter('search')).toEqual({ searchQuery: '' })
    })

    it('clears frequency', () => {
      expect(clearFilter('frequency')).toEqual({ maxGnomadAf: null })
    })

    it('clears nothing for an unknown id', () => {
      expect(clearFilter('nope' as never)).toEqual({})
    })

    it('clears panels with both fields', () => {
      const result = clearFilter('panels')
      expect(result).toHaveProperty('activePanelIds')
      expect(result).toHaveProperty('panelPaddingBp')
    })
  })
})
