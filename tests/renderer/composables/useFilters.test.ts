/**
 * Unit tests for useFilters composable
 *
 * Tests filter state management,
 * hasActiveFilters computed, clear methods, and IPC parameter generation.
 *
 * Uses createFilters() factory directly — each test gets its own instance.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { withSetup } from '../../utils/test-helpers'
import { createFilters } from '@renderer/composables/useFilters'
import { createFilterState } from '../../../src/shared/filters/filterDefaults'

describe('useFilters', () => {
  let app: { unmount: () => void }

  afterEach(() => {
    if (app) app.unmount()
  })

  describe('Initial state', () => {
    it('initializes with empty filter state', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      expect(result.filters.value.geneSymbol).toBe('')
      expect(result.filters.value.consequences).toEqual([])
      expect(result.filters.value.funcs).toEqual([])
      expect(result.filters.value.clinvars).toEqual([])
      expect(result.filters.value.maxGnomadAf).toBeNull()
      expect(result.filters.value.minCadd).toBeNull()
      expect(result.filters.value.minCarriers).toBeNull()
      expect(result.filters.value.columnFilters).toEqual({})
    })

    it('initializes with empty search term', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      expect(result.searchTerm.value).toBe('')
    })

    it('initializes with no presets selected', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      expect(result.selectedImpactPresets.value).toEqual([])
    })

    it('hasActiveFilters returns false for initial state', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      expect(result.hasActiveFilters.value).toBe(false)
    })
  })

  describe('hasActiveFilters computed', () => {
    it('returns true when geneSymbol is set', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.geneSymbol = 'BRCA1'
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when searchTerm is set', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.searchTerm.value = 'chr1:12345'
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when consequences array is not empty', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.consequences = ['missense_variant']
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when funcs array is not empty', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.funcs = ['protein_coding']
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when clinvars array is not empty', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.clinvars = ['Pathogenic']
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when maxGnomadAf is set (> 0)', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.maxGnomadAf = 0.01
      expect(result.hasActiveFilters.value).toBe(true)
    })

    // 0 = only variants gnomAD has never seen (or without a frequency)
    it('returns true when maxGnomadAf is 0', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.maxGnomadAf = 0
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when minCadd is set (>= 0)', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.minCadd = 20
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when minCadd is 0', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.minCadd = 0
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when minCarriers is set (> 0)', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.minCarriers = 2
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when impact presets are selected', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.selectedImpactPresets.value = ['high']
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when activePanelIds is not empty', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.activePanelIds = ['panel-1']
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns true when inheritanceModes is not empty', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.inheritanceModes = ['AD']
      expect(result.hasActiveFilters.value).toBe(true)
    })

    it('returns false after clearAllFilters()', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.geneSymbol = 'BRCA1'
      result.searchTerm.value = 'test'
      expect(result.hasActiveFilters.value).toBe(true)

      result.clearAllFilters()
      expect(result.hasActiveFilters.value).toBe(false)
    })
  })

  describe('clearAllFilters', () => {
    it('resets all filter state to initial values', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      // Set various filters
      result.filters.value.geneSymbol = 'BRCA1'
      result.filters.value.consequences = ['missense_variant']
      result.filters.value.maxGnomadAf = 0.01
      result.filters.value.minCadd = 20
      result.filters.value.columnFilters = {
        'sv.vaf': { operator: '>=', value: 0.5 }
      }
      result.searchTerm.value = 'test'

      result.clearAllFilters()

      expect(result.filters.value.geneSymbol).toBe('')
      expect(result.filters.value.consequences).toEqual([])
      expect(result.filters.value.maxGnomadAf).toBeNull()
      expect(result.filters.value.minCadd).toBeNull()
      expect(result.filters.value.columnFilters).toEqual({})
      expect(result.searchTerm.value).toBe('')
    })

    it('clears all presets', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.selectedImpactPresets.value = ['high']

      result.clearAllFilters()

      expect(result.selectedImpactPresets.value).toEqual([])
    })
  })

  describe('clearFilter', () => {
    it('clearing clinvars keeps the other drawer filters (#483)', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance
      result.filters.value.maxGnomadAf = 0.001
      result.filters.value.minCadd = 20
      result.filters.value.acmgClassifications = ['LP']
      result.filters.value.clinvars = ['Pathogenic']

      result.clearFilter('clinvars')

      expect(result.filters.value.clinvars).toEqual([])
      expect(result.filters.value.maxGnomadAf).toBe(0.001)
      expect(result.filters.value.minCadd).toBe(20)
      expect(result.filters.value.acmgClassifications).toEqual(['LP'])
    })

    it('clears gene filter', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.geneSymbol = 'BRCA1'
      result.clearFilter('gene')
      expect(result.filters.value.geneSymbol).toBe('')
    })

    it('clears impact filter (consequences array)', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.consequences = ['missense_variant']
      result.clearFilter('impact')
      expect(result.filters.value.consequences).toEqual([])
    })

    it('clears frequency filter', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.maxGnomadAf = 0.01

      result.clearFilter('frequency')

      expect(result.filters.value.maxGnomadAf).toBeNull()
    })

    it('clears CADD filter', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.minCadd = 20

      result.clearFilter('cadd')

      expect(result.filters.value.minCadd).toBeNull()
    })

    it('clears impact presets', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.selectedImpactPresets.value = ['high', 'moderate']

      result.clearFilter('impact')

      expect(result.selectedImpactPresets.value).toEqual([])
    })

    it('clears search filter', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.searchTerm.value = 'chr1:12345'

      result.clearFilter('search')

      expect(result.searchTerm.value).toBe('')
    })
  })

  describe('getIpcParams', () => {
    it('returns object with snake_case keys', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.maxGnomadAf = 0.01
      result.filters.value.minCadd = 20

      const params = result.getIpcParams()

      expect(params).toHaveProperty('gnomad_af_max')
      expect(params).toHaveProperty('cadd_min')
    })

    it('includes searchTerm as search_term', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.searchTerm.value = 'chr1:12345'

      const params = result.getIpcParams()

      expect(params.search_term).toBe('chr1:12345')
    })

    it('converts filter state correctly', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.geneSymbol = 'BRCA1'
      result.filters.value.consequences = ['missense_variant']
      result.filters.value.maxGnomadAf = 0.01

      const params = result.getIpcParams()

      expect(params.gene_symbol).toBe('BRCA1')
      expect(params.consequences).toEqual(['missense_variant'])
      expect(params.gnomad_af_max).toBe(0.01)
    })

    it('clones column filters into IPC-safe params', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.columnFilters = {
        gene_symbol: { operator: 'like', value: 'BRCA%' }
      }

      const params = result.getIpcParams()

      expect(params.column_filters).toEqual({
        gene_symbol: { operator: 'like', value: 'BRCA%' }
      })
      expect(params.column_filters).not.toBe(result.filters.value.columnFilters)
    })
  })

  describe('activeFiltersList computed', () => {
    it('returns empty array for no active filters', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      expect(result.activeFiltersList.value).toEqual([])
    })

    it('returns active filters for display', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.geneSymbol = 'BRCA1'
      result.filters.value.maxGnomadAf = 0.01

      const list = result.activeFiltersList.value

      expect(list.length).toBeGreaterThan(0)
      expect(Array.isArray(list)).toBe(true)
    })
  })

  describe('reset', () => {
    it('is an alias for clearAllFilters', () => {
      const [result, appInstance] = withSetup(() => createFilters())
      app = appInstance

      result.filters.value.geneSymbol = 'BRCA1'
      result.searchTerm.value = 'test'

      result.reset()

      expect(result.filters.value.geneSymbol).toBe('')
      expect(result.searchTerm.value).toBe('')
      expect(result.hasActiveFilters.value).toBe(false)
    })
  })
})

describe('useFilters: carrier cap (#455)', () => {
  it('is an active filter with a chip, and reaches the IPC params', () => {
    const [result, app] = withSetup(() => createFilters())
    try {
      result.filters.value.maxCarriers = 3

      expect(result.hasActiveFilters.value).toBe(true)
      expect(result.activeFiltersList.value).toContainEqual({
        id: 'max-carriers',
        label: 'Seen in',
        value: '≤ 3 cases'
      })
      expect(result.getIpcParams().carrier_count_max).toBe(3)
    } finally {
      app.unmount()
    }
  })

  it('is turned off by its chip and by Clear all', () => {
    const [result, app] = withSetup(() => createFilters())
    try {
      result.filters.value.maxCarriers = 3
      result.clearFilter('max-carriers')
      expect(result.filters.value.maxCarriers).toBeNull()

      result.filters.value.maxCarriers = 3
      result.clearAllFilters()
      expect(result.filters.value.maxCarriers).toBeNull()
      expect(result.hasActiveFilters.value).toBe(false)
    } finally {
      app.unmount()
    }
  })

  it('the internal frequency alone is an active filter too', () => {
    const [result, app] = withSetup(() => createFilters())
    try {
      result.filters.value.maxInternalAf = 0.05
      expect(result.hasActiveFilters.value).toBe(true)
    } finally {
      app.unmount()
    }
  })

  describe('Filters on what a carrier has', () => {
    const NAMES = {
      tag: (id: number) => (id === 4 ? 'Candidate' : undefined),
      family: (id: number) => (id === 2 ? 'Smith' : undefined)
    }
    const chips = (f: ReturnType<typeof createFilters>) =>
      f.activeFiltersList.value.map(({ id, value }) => [id, value])

    it('reads global annotations by default and has a chip only for another scope', () => {
      const f = createFilters()
      expect(f.filters.value.annotationScope).toBe('all')
      f.filters.value.annotationScope = 'case'
      expect(chips(f)).toEqual([]) // it changes nothing without an annotation filter
      f.filters.value.starredOnly = true
      expect(chips(f)).toEqual([
        ['starred', 'only'],
        ['annotationScope', "Carrier's own"]
      ])
      f.clearFilter('annotationScope')
      expect(f.filters.value.annotationScope).toBe('all')
      f.filters.value.annotationScope = 'case'
      f.clearAllFilters()
      expect(f.filters.value.annotationScope).toBe('all')
    })

    it('names the tags and the family on the chips', () => {
      const f = createFilters(NAMES)
      f.filters.value.tagIds = [4, 5]
      f.filters.value.inheritanceModes = ['homozygous']
      expect(chips(f)).toEqual([
        ['tags', 'Candidate, tag 5'],
        ['inheritance', 'HOM']
      ])
      f.filters.value.inheritanceModes = ['de_novo']
      expect(chips(f)[1]).toEqual(['inheritance', 'DN (any family)'])
      f.filters.value.analysisGroupId = 2
      expect(chips(f)[1]).toEqual(['inheritance', 'DN (Smith)'])

      f.clearFilter('inheritance')
      f.clearFilter('tags')
      expect(f.filters.value.analysisGroupId).toBeNull()
      expect(f.hasActiveFilters.value).toBe(false)
    })

    it('has every filter field of the case view', () => {
      const f = createFilters()
      expect(Object.keys(f.filters.value).sort()).toEqual(Object.keys(createFilterState()).sort())
    })
  })
})
