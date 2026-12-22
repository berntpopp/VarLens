import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import TextSuggestColumnFilter from '../../../../src/renderer/src/components/variant-table/TextSuggestColumnFilter.vue'

const vuetify = createVuetify({ components, directives })

const sampleSuggestions = ['BRCA1', 'BRCA2', 'TP53', 'EGFR', 'KRAS']

function mountFilter(props: Record<string, unknown> = {}) {
  return mount(TextSuggestColumnFilter, {
    props: { columnTitle: 'Gene', suggestions: sampleSuggestions, ...props },
    global: { plugins: [vuetify] }
  })
}

describe('TextSuggestColumnFilter', () => {
  describe('rendering', () => {
    it('renders a v-card with the column title', () => {
      const wrapper = mountFilter()
      const card = wrapper.find('.v-card')
      expect(card.exists()).toBe(true)
      expect(wrapper.text()).toContain('Gene')
    })

    it('offers the suggestions of the column', () => {
      const wrapper = mountFilter()
      expect(wrapper.findComponent({ name: 'VCombobox' }).props('items')).toEqual(sampleSuggestions)
    })

    it('renders Clear and Apply buttons', () => {
      const wrapper = mountFilter()
      const buttons = wrapper.findAllComponents({ name: 'VBtn' })
      const buttonTexts = buttons.map((b) => b.text())
      expect(buttonTexts).toContain('Clear')
      expect(buttonTexts).toContain('Apply')
    })
  })

  describe('initial values', () => {
    it('uses initialValue when provided', () => {
      const wrapper = mountFilter({ initialValue: 'BRCA1' })
      expect(wrapper.find<HTMLInputElement>('input[type="text"]').element.value).toBe('BRCA1')
    })

    it('starts empty when no initialValue', () => {
      const wrapper = mountFilter()
      expect(wrapper.find<HTMLInputElement>('input[type="text"]').element.value).toBe('')
    })
  })

  describe('events', () => {
    it('emits apply with like operator and value when Apply is clicked', async () => {
      const wrapper = mountFilter({ initialValue: 'BRCA1' })
      const applyBtn = wrapper.findAllComponents({ name: 'VBtn' }).find((b) => b.text() === 'Apply')
      expect(applyBtn).toBeDefined()
      await applyBtn!.trigger('click')
      expect(wrapper.emitted('apply')).toBeTruthy()
      expect(wrapper.emitted('apply')![0]).toEqual([{ operator: 'like', value: 'BRCA1' }])
    })

    it('emits clear when Clear is clicked', async () => {
      const wrapper = mountFilter()
      const clearBtn = wrapper.findAllComponents({ name: 'VBtn' }).find((b) => b.text() === 'Clear')
      expect(clearBtn).toBeDefined()
      await clearBtn!.trigger('click')
      expect(wrapper.emitted('clear')).toBeTruthy()
    })

    // Gene, cDNA and protein columns of a real case have too many values to list.
    it('applies typed text when there are no suggestions', async () => {
      const wrapper = mountFilter({ suggestions: [] })
      await wrapper.find<HTMLInputElement>('input[type="text"]').setValue('  c.123A ')
      await wrapper
        .findAllComponents({ name: 'VBtn' })
        .find((b) => b.text() === 'Apply')!
        .trigger('click')
      expect(wrapper.emitted('apply')).toEqual([[{ operator: 'like', value: 'c.123A' }]])
    })

    it('applies the typed text on Enter, not the first suggestion that contains it', async () => {
      const wrapper = mountFilter()
      await wrapper.find<HTMLInputElement>('input[type="text"]').setValue('BRCA')
      await wrapper
        .find<HTMLInputElement>('input[type="text"]')
        .trigger('keydown', { key: 'Enter' })
      expect(wrapper.emitted('apply')).toEqual([[{ operator: 'like', value: 'BRCA' }]])
    })

    it('clears the filter when an erased text is applied', async () => {
      const wrapper = mountFilter({ initialValue: 'BRCA1' })
      await wrapper.find<HTMLInputElement>('input[type="text"]').setValue('')
      await wrapper
        .findAllComponents({ name: 'VBtn' })
        .find((b) => b.text() === 'Apply')!
        .trigger('click')
      expect(wrapper.emitted('apply')).toBeFalsy()
      expect(wrapper.emitted('clear')).toHaveLength(1)
    })

    it('does not emit apply when value is empty', async () => {
      const wrapper = mountFilter()
      const applyBtn = wrapper.findAllComponents({ name: 'VBtn' }).find((b) => b.text() === 'Apply')
      await applyBtn!.trigger('click')
      expect(wrapper.emitted('apply')).toBeFalsy()
    })
  })
})
