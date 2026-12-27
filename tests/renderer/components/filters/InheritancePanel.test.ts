import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, provide, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import InheritancePanel from '@renderer/components/filters/drawer/InheritancePanel.vue'
import { FilterDrawerBaseKey } from '@renderer/components/filters/drawer/drawerState'
import { resetAnalysisGroupsState } from '@renderer/composables/useAnalysisGroups'
import { createMockApi } from '../../../utils/mock-api'

const FAMILIES: Record<number, string[]> = {
  1: ['proband', 'father', 'mother'],
  2: ['proband', 'mother'],
  3: ['proband', 'sibling']
}
let wrapper: VueWrapper

async function mountPanel(
  analysisGroupId: number | null,
  modes: string[] = [],
  view?: 'case' | 'cohort'
) {
  const filters = ref({ analysisGroupId, inheritanceModes: modes, considerPhasing: false })
  const Host = defineComponent({
    setup() {
      provide(FilterDrawerBaseKey, { filters, isFilterGroupActive: () => false } as never)
      return () =>
        h(components.VExpansionPanels, { modelValue: ['inheritance'], multiple: true }, () =>
          h(InheritancePanel, { view })
        )
    }
  })
  wrapper = mount(Host, {
    global: {
      plugins: [createPinia(), createVuetify({ components, directives })],
      stubs: { AnalysisGroupsDialog: true }
    }
  })
  await flushPromises()
  return filters
}
const chip = (abbr: string) =>
  wrapper.findAllComponents({ name: 'VChip' }).find((c) => c.text().startsWith(abbr))!
const notice = () => wrapper.find('[data-testid="de-novo-unavailable"]')

beforeEach(() => {
  resetAnalysisGroupsState()
  const api = createMockApi()
  api.analysisGroups.get = vi.fn(async (id: number) => ({
    id,
    members: FAMILIES[id].map((role, i) => ({ case_id: i, role }))
  })) as never
  window.api = api as unknown as typeof window.api
})
afterEach(() => wrapper.unmount())

describe('InheritancePanel: de novo without both parents', () => {
  it('offers DN for a trio', async () => {
    await mountPanel(1)
    expect(chip('DN').props('disabled')).toBe(false)
    expect(notice().exists()).toBe(false)
  })

  it.each([
    [2, 'no father'],
    [3, 'no father and no mother']
  ])('family %i: DN is off and the panel says why', async (id, reason) => {
    await mountPanel(id)
    expect(chip('DN').props('disabled')).toBe(true)
    expect(chip('AR').props('disabled')).toBe(false)
    expect(notice().text().replace(/\s+/g, ' ')).toContain(`this family has ${reason}.`)
  })

  it('lets a DN that is already selected be removed', async () => {
    const filters = await mountPanel(2, ['de_novo'])
    expect(notice().exists()).toBe(true)
    await chip('DN').trigger('click')
    expect(filters.value.inheritanceModes).toEqual([])
    await flushPromises()
    expect(chip('DN').props('disabled')).toBe(true)
  })
})

describe('InheritancePanel: a member that is not completely imported', () => {
  const unfinished = () => wrapper.find('[data-testid="family-unfinished"]')
  beforeEach(() => {
    window.api.analysisGroups.list = vi.fn(async () => [
      { id: 1, name: 'Trio', unfinished_members: [{ case_name: 'Dad', role: 'father' }] },
      { id: 2, name: 'Duo' },
      ...Array.from({ length: 6 }, (_, i) => ({
        id: 10 + i,
        name: `F${i}`,
        unfinished_members: [{ case_name: `C${i}`, role: 'mother' }]
      }))
    ]) as never
    FAMILIES[10] = ['proband', 'father', 'mother']
  })

  it.each(['case', 'cohort'] as const)(
    '%s view: says why the family is not judged',
    async (view) => {
      await mountPanel(1, [], view)
      expect(unfinished().text()).toContain('match no variants in its family')
      expect(unfinished().text()).toContain('Trio: Dad (father)')
      expect(unfinished().text()).not.toContain('F0')
      wrapper.unmount()
      await mountPanel(2, [], view)
      expect(unfinished().exists()).toBe(false)
    }
  )

  it('cohort view, any family: names the families that are left out', async () => {
    await mountPanel(null, [], 'cohort')
    expect(unfinished().text()).toMatch(/Trio: Dad \(father\).*F3: C3 \(mother\).*and 2 more/s)
    wrapper.unmount()
    await mountPanel(null)
    expect(unfinished().exists()).toBe(false)
  })
})

describe('InheritancePanel: the cohort view', () => {
  const noFamilies = () => wrapper.find('[data-testid="cohort-no-families"]')

  it('offers the segregation modes for any family', async () => {
    window.api.analysisGroups.list = vi.fn(async () => [
      { id: 1, name: 'Family 1', group_type: 'family' }
    ]) as never
    const filters = await mountPanel(null, [], 'cohort')
    expect(noFamilies().exists()).toBe(false)
    expect(wrapper.text()).toContain('Counts and frequencies stay those of all carriers.')
    expect(chip('DN').props('disabled')).toBe(false)
    await chip('DN').trigger('click')
    expect(filters.value.inheritanceModes).toEqual(['de_novo'])
    expect(chip('DN').attributes('aria-pressed')).toBe('true')
  })

  it('says when there is no family to judge', async () => {
    await mountPanel(null, [], 'cohort')
    expect(noFamilies().text()).toContain('No families are defined')
  })

  it('needs both parents in a selected family, and has no phasing switch', async () => {
    await mountPanel(2, ['compound_het'], 'cohort')
    expect(chip('DN').props('disabled')).toBe(true)
    expect(wrapper.text()).not.toContain('Consider phased variants')
  })

  it('still asks for a family in the case view', async () => {
    await mountPanel(null)
    expect(chip('DN').props('disabled')).toBe(true)
    expect(noFamilies().exists()).toBe(false)
  })
})
