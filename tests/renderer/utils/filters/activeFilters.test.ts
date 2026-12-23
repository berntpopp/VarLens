import { describe, it, expect } from 'vitest'
import {
  buildActiveFiltersList,
  buildColumnFilterChips,
  formatAfPercent
} from '../../../../src/renderer/src/utils/filters/activeFilters'
import type { FilterState } from '../../../../src/shared/types/filters'
import { CARRIER_FREQUENCY_COPY } from '../../../../src/renderer/src/config/uiCopyConfig'
import type { ColumnFiltersParam } from '../../../../src/shared/types/column-filters'
import { presetView } from '../../helpers/preset-view'

function makeDefaultFilters(overrides: Partial<FilterState> = {}): FilterState {
  return {
    searchQuery: '',
    geneSymbol: '',
    consequences: [],
    funcs: [],
    clinvars: [],
    maxGnomadAf: null,
    minCadd: null,
    minCarriers: null,
    tagIds: [],
    starredOnly: false,
    hasCommentOnly: false,
    acmgClassifications: [],
    annotationScope: 'case',
    activePanelIds: [],
    panelPaddingBp: 5000,
    maxInternalAf: null,
    inheritanceModes: [],
    analysisGroupId: null,
    considerPhasing: false,
    columnFilters: {},
    ...overrides
  }
}

describe('buildActiveFiltersList', () => {
  it('returns empty array when no filters active', () => {
    expect(buildActiveFiltersList(makeDefaultFilters())).toEqual([])
  })

  it('formats AF filter with operator in value', () => {
    const result = buildActiveFiltersList(makeDefaultFilters({ maxGnomadAf: 0.01 }))
    const af = result.find((f) => f.id === 'frequency')
    expect(af).toBeDefined()
    expect(af!.label).toBe('AF')
    expect(af!.value).toBe('<= 1.00%')
  })

  it('formats CADD filter with operator in value', () => {
    const result = buildActiveFiltersList(makeDefaultFilters({ minCadd: 20 }))
    const cadd = result.find((f) => f.id === 'cadd')
    expect(cadd).toBeDefined()
    expect(cadd!.label).toBe('CADD')
    expect(cadd!.value).toBe('>= 20')
  })

  it('includes search filter', () => {
    const result = buildActiveFiltersList(makeDefaultFilters({ searchQuery: 'BRCA1' }))
    expect(result).toContainEqual({ id: 'search', label: 'Search', value: 'BRCA1' })
  })

  it('includes gene filter', () => {
    const result = buildActiveFiltersList(makeDefaultFilters({ geneSymbol: 'TP53' }))
    expect(result).toContainEqual({ id: 'gene', label: 'Gene', value: 'TP53' })
  })

  it('includes impact presets', () => {
    const result = buildActiveFiltersList(makeDefaultFilters(), ['HIGH', 'MODERATE'])
    expect(result).toContainEqual({ id: 'impact', label: 'Impact', value: 'HIGH, MODERATE' })
  })

  it('includes starred filter', () => {
    const result = buildActiveFiltersList(makeDefaultFilters({ starredOnly: true }))
    expect(result).toContainEqual({ id: 'starred', label: 'Starred', value: 'only' })
  })

  it('includes unreviewedHot filter chip when unreviewedHotOnly is true (#149)', () => {
    const result = buildActiveFiltersList(makeDefaultFilters({ unreviewedHotOnly: true }))
    expect(result).toContainEqual({ id: 'unreviewedHot', label: 'Alert', value: 'Unreviewed hot' })
  })

  it('omits unreviewedHot filter chip when unreviewedHotOnly is false (#149)', () => {
    const result = buildActiveFiltersList(makeDefaultFilters({ unreviewedHotOnly: false }))
    expect(result.find((f) => f.id === 'unreviewedHot')).toBeUndefined()
  })

  it('clears unreviewedHotOnly and serializes unreviewed_hot via createFilters (#149)', async () => {
    const { createFilters } = await import('../../../../src/renderer/src/composables/useFilters')
    const f = createFilters()
    f.filters.value.unreviewedHotOnly = true
    expect(f.activeFiltersList.value).toContainEqual({
      id: 'unreviewedHot',
      label: 'Alert',
      value: 'Unreviewed hot'
    })
    expect(f.getIpcParams().unreviewed_hot).toBe(true)
    const { presetJsonToSave } =
      await import('../../../../src/renderer/src/utils/filters/presetApplication')
    const presetJson = presetJsonToSave(f.filters.value, [], 'cohort')
    expect(presetJson.unreviewedHotOnly).toBe(true)
    f.clearFilter('unreviewedHot')
    expect(f.filters.value.unreviewedHotOnly).toBe(false)
    expect(f.activeFiltersList.value.find((c) => c.id === 'unreviewedHot')).toBeUndefined()
    const view = presetView('cohort')
    view.turnOn(presetJson)
    expect(view.filters().unreviewedHotOnly).toBe(true)
  })

  it('includes ACMG filter', () => {
    const result = buildActiveFiltersList(
      makeDefaultFilters({ acmgClassifications: ['Pathogenic', 'Likely pathogenic'] })
    )
    const acmg = result.find((f) => f.id === 'acmg')
    expect(acmg).toBeDefined()
    expect(acmg!.value).toBe('Pathogenic, Likely pathogenic')
  })

  // Internal AF filter chip
  describe('internal AF chip', () => {
    it('shows internal AF chip when maxInternalAf is set', () => {
      const result = buildActiveFiltersList(makeDefaultFilters({ maxInternalAf: 0.05 }))
      const chip = result.find((f) => f.id === 'internal-frequency')
      expect(chip).toBeDefined()
      expect(chip!.label).toBe(CARRIER_FREQUENCY_COPY.chip)
      expect(chip!.value).toBe('\u2264 5.00%')
    })

    it('does not show internal AF chip when null', () => {
      const result = buildActiveFiltersList(makeDefaultFilters({ maxInternalAf: null }))
      expect(result.find((f) => f.id === 'internal-frequency')).toBeUndefined()
    })

    it('does not show internal AF chip when zero', () => {
      const result = buildActiveFiltersList(makeDefaultFilters({ maxInternalAf: 0 }))
      expect(result.find((f) => f.id === 'internal-frequency')).toBeUndefined()
    })

    it('keeps significant digits for a very small max AF (#504)', () => {
      const result = buildActiveFiltersList(
        makeDefaultFilters({ maxGnomadAf: 0.00001, maxInternalAf: 0.00001 })
      )
      expect(result.find((f) => f.id === 'frequency')!.value).toBe('<= 0.001%')
      expect(result.find((f) => f.id === 'internal-frequency')!.value).toBe('\u2264 0.001%')
    })

    // custom % -> AF fraction, as the custom field stores it
    it.each([
      [0.015, '0.015'],
      [0.125, '0.125'],
      [0.014, '0.014'],
      [1.005, '1.005'],
      [0.5, '0.50'],
      [1, '1.00']
    ])('shows a custom %s%% threshold as the value applied', (percent, shown) => {
      expect(formatAfPercent(percent / 100)).toBe(shown)
    })

    it('formats small percentages correctly', () => {
      const result = buildActiveFiltersList(makeDefaultFilters({ maxInternalAf: 0.001 }))
      const chip = result.find((f) => f.id === 'internal-frequency')
      expect(chip!.value).toBe('\u2264 0.10%')
    })
  })

  // Inheritance mode filter chips
  describe('inheritance mode chips', () => {
    it('shows inheritance chip with single mode abbreviation', () => {
      const result = buildActiveFiltersList(
        makeDefaultFilters({ inheritanceModes: ['homozygous'] })
      )
      const chip = result.find((f) => f.id === 'inheritance')
      expect(chip).toBeDefined()
      expect(chip!.label).toBe('Inheritance')
      expect(chip!.value).toBe('HOM')
    })

    it('shows inheritance chip with multiple mode abbreviations', () => {
      const result = buildActiveFiltersList(
        makeDefaultFilters({ inheritanceModes: ['homozygous', 'heterozygous', 'de_novo'] })
      )
      const chip = result.find((f) => f.id === 'inheritance')
      expect(chip!.value).toBe('HOM, HET, DN (any family)')
    })

    it('does not show inheritance chip when no modes selected', () => {
      const result = buildActiveFiltersList(makeDefaultFilters({ inheritanceModes: [] }))
      expect(result.find((f) => f.id === 'inheritance')).toBeUndefined()
    })

    it('handles unknown mode gracefully', () => {
      const result = buildActiveFiltersList(
        makeDefaultFilters({ inheritanceModes: ['unknown_mode'] })
      )
      const chip = result.find((f) => f.id === 'inheritance')
      expect(chip!.value).toBe('unknown_mode')
    })

    it('shows all solo mode abbreviations correctly', () => {
      const result = buildActiveFiltersList(
        makeDefaultFilters({
          inheritanceModes: ['homozygous', 'heterozygous', 'x_hemizygous', 'candidate_compound_het']
        })
      )
      const chip = result.find((f) => f.id === 'inheritance')
      expect(chip!.value).toBe('HOM, HET, X_HEMI, CH?')
    })

    it('shows all trio mode abbreviations correctly', () => {
      const result = buildActiveFiltersList(
        makeDefaultFilters({
          inheritanceModes: ['de_novo', 'autosomal_recessive', 'compound_het']
        })
      )
      const chip = result.find((f) => f.id === 'inheritance')
      expect(chip!.value).toBe('DN, AR, CH (any family)')
    })
  })

  // Column filter chip tests
  describe('column filter chips', () => {
    it('adds chip for numeric column filter with >= operator', () => {
      const columnFilters: ColumnFiltersParam = {
        cadd_phred: { operator: '>=', value: 20 }
      }
      const result = buildActiveFiltersList(makeDefaultFilters(), [], columnFilters)
      const chip = result.find((f) => f.id === 'col:cadd_phred')
      expect(chip).toBeDefined()
      expect(chip!.label).toBe('CADD')
      expect(chip!.value).toBe('>= 20')
    })

    it('adds chip for numeric column filter with <= operator', () => {
      const columnFilters: ColumnFiltersParam = {
        gnomad_af: { operator: '<=', value: 0.01 }
      }
      const result = buildActiveFiltersList(makeDefaultFilters(), [], columnFilters)
      const chip = result.find((f) => f.id === 'col:gnomad_af')
      expect(chip).toBeDefined()
      expect(chip!.label).toBe('gnomAD AF')
      expect(chip!.value).toBe('<= 0.01')
    })

    it('adds chip for categorical column filter with in operator', () => {
      const columnFilters: ColumnFiltersParam = {
        consequence: { operator: 'in', value: ['missense', 'nonsense', 'frameshift'] }
      }
      const result = buildActiveFiltersList(makeDefaultFilters(), [], columnFilters)
      const chip = result.find((f) => f.id === 'col:consequence')
      expect(chip).toBeDefined()
      expect(chip!.label).toBe('Impact')
      expect(chip!.value).toBe('3 selected')
    })

    it('labels the SO-term column and drawer filter "Consequence"', () => {
      const result = buildActiveFiltersList(makeDefaultFilters({ funcs: ['stop_gained'] }), [], {
        func: { operator: 'in', value: ['missense_variant'] }
      })
      expect(result.find((f) => f.id === 'col:func')!.label).toBe('Consequence')
      expect(result.find((f) => f.id === 'funcs')!.label).toBe('Consequence')
    })

    it('adds chip for text column filter with like operator', () => {
      const columnFilters: ColumnFiltersParam = {
        gene_symbol: { operator: 'like', value: 'BRCA' }
      }
      const result = buildActiveFiltersList(makeDefaultFilters(), [], columnFilters)
      const chip = result.find((f) => f.id === 'col:gene_symbol')
      expect(chip).toBeDefined()
      expect(chip!.label).toBe('Gene')
      expect(chip!.value).toBe('~ BRCA')
    })

    it('adds chips for multiple column filters', () => {
      const columnFilters: ColumnFiltersParam = {
        cadd_phred: { operator: '>=', value: 15 },
        chr: { operator: '=', value: '1' },
        consequence: { operator: 'in', value: ['missense'] }
      }
      const result = buildActiveFiltersList(makeDefaultFilters(), [], columnFilters)
      const colChips = result.filter((f) => f.id.startsWith('col:'))
      expect(colChips).toHaveLength(3)
    })

    it('uses column key as label for unknown columns', () => {
      const columnFilters: ColumnFiltersParam = {
        custom_field: { operator: '=', value: 'test' }
      }
      const result = buildActiveFiltersList(makeDefaultFilters(), [], columnFilters)
      const chip = result.find((f) => f.id === 'col:custom_field')
      expect(chip).toBeDefined()
      expect(chip!.label).toBe('custom_field')
      expect(chip!.value).toBe('= test')
    })

    it('column filter chips appear after standard filter chips', () => {
      const columnFilters: ColumnFiltersParam = {
        gene_symbol: { operator: 'like', value: 'BRCA' }
      }
      const result = buildActiveFiltersList(
        makeDefaultFilters({ searchQuery: 'test' }),
        [],
        columnFilters
      )
      expect(result.length).toBe(2)
      expect(result[0].id).toBe('search')
      expect(result[1].id).toBe('col:gene_symbol')
    })

    it('returns empty when columnFilters is empty object', () => {
      const result = buildActiveFiltersList(makeDefaultFilters(), [], {})
      expect(result).toEqual([])
    })
  })
})

describe('buildColumnFilterChips', () => {
  it('prefixes ids by source and says when missing values pass', () => {
    expect(
      buildColumnFilterChips(
        {
          cadd: { operator: '>=', value: 20, includeEmpty: true },
          gene_symbol: { operator: 'in', value: ['BRCA1', 'TP53'] },
          gnomad_af: { operator: 'is_null', value: '' }
        },
        'dsl'
      )
    ).toEqual([
      { id: 'dsl:cadd', label: 'CADD', value: '>= 20 or missing' },
      { id: 'dsl:gene_symbol', label: 'Gene', value: '2 selected' },
      { id: 'dsl:gnomad_af', label: 'gnomAD AF', value: 'is empty' }
    ])
  })
})
