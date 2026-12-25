/**
 * ShortlistRankingDialog and its sections, mounted against a mocked preset
 * store: list and locked built-ins, editing, field errors, keyboard reorder,
 * group add, save gating.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { computed, ref, type Ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { refusalOf } from '../../helpers/guarded-save'
import type { FilterPreset } from '../../../../src/shared/types/filter-presets'
import type { ShortlistConfig } from '../../../../src/shared/types/shortlist'
import { VARVIS_EVIDENCE_TEMPLATE } from '../../../../src/shared/config/evidence-rulesets/varvis-template'

let presets: Ref<FilterPreset[]>
const updatePreset = vi.fn()
const canWrite = ref(true)
const showSnack = vi.fn()

vi.mock('../../../../src/renderer/src/composables/useFilterPresetStore', async (orig) => ({
  ...(await orig<object>()),
  useFilterPresetStore: () => ({
    presets,
    loadPresets: vi.fn().mockResolvedValue(undefined),
    savePreset: vi.fn(),
    updatePreset,
    deletePreset: vi.fn()
  })
}))
vi.mock('../../../../src/renderer/src/composables/usePermissions', () => ({
  usePermissions: () => ({ canWrite: computed(() => canWrite.value) })
}))
vi.mock('../../../../src/renderer/src/composables/useAppState', () => ({
  useAppState: () => ({ showSnack, selectedCaseId: ref(null) })
}))

import ShortlistRankingDialog from '../../../../src/renderer/src/components/shortlist-ranking/ShortlistRankingDialog.vue'

const weights = { impact: 0, pathogenicity: 0, rarity: 0, clinvar: 0, phenotype: 0 }
const config = (): ShortlistConfig => ({
  variantTypeScope: ['snv', 'indel'],
  topN: 100,
  baseFilters: { maxGnomadAf: 0.01, consequences: ['HIGH'] },
  rankConfig: { weights, ruleset: structuredClone(VARVIS_EVIDENCE_TEMPLATE) }
})
const preset = (
  id: number,
  name: string,
  shortlist: ShortlistConfig,
  isBuiltIn: boolean
): FilterPreset => ({
  id,
  name,
  description: null,
  filterJson: { shortlist },
  kind: 'shortlist',
  isBuiltIn,
  isVisible: true,
  sortOrder: id,
  createdAt: 0,
  updatedAt: 0
})

async function mountDialog(presetId: number): Promise<VueWrapper> {
  const wrapper = mount(ShortlistRankingDialog, {
    props: { open: true, presetId },
    global: {
      plugins: [createVuetify({ components, directives })],
      stubs: { VDialog: { template: '<div><slot /></div>' } }
    }
  })
  await flushPromises()
  return wrapper
}
const ruleIds = (w: VueWrapper): string[] =>
  w.findAll('[data-testid="ranking-rule-row"]').map((r) => r.attributes('data-problem-key')!)

beforeEach(() => {
  setActivePinia(createPinia())
  canWrite.value = true
  updatePreset
    .mockReset()
    .mockImplementation(async (id: number, p) => preset(id, p.name, p.filterJson.shortlist, false))
  presets = ref([
    preset(1, 'Tier 1', { ...config(), rankConfig: { weights } }, true),
    preset(2, 'Evidence (beta)', config(), true),
    preset(3, 'My lab', config(), false)
  ])
  const list = async (): Promise<FilterPreset[]> => presets.value
  window.api = { presets: { list } } as unknown as typeof window.api
})

describe('ShortlistRankingDialog', () => {
  it('lists rankings with built-ins locked and opens a built-in read-only', async () => {
    const w = await mountDialog(2)
    expect(w.find('[data-testid="ranking-list"]').text()).toContain('My lab')
    const locked = w.findAll('.visually-hidden').filter((e) => e.text() === 'Built-in, read-only')
    expect(locked.length).toBeGreaterThanOrEqual(2)
    expect(w.find('[data-testid="ranking-duplicate"]').exists()).toBe(true)
    expect(w.find('[data-testid="ranking-save"]').exists()).toBe(false)
    expect(w.find('[data-testid="group-add"]').exists()).toBe(false)
  })

  it('shows weighted presets as a read-only summary', async () => {
    const w = await mountDialog(1)
    expect(w.find('[data-testid="ranking-legacy"]').text()).toContain('HIGH')
  })

  it('edits a user ranking: field error, problem count, Save disabled until fixed', async () => {
    const w = await mountDialog(3)
    const topN = w.find('[data-problem-key="topN"] input')
    await topN.setValue('0')
    expect(w.find('[data-problem-key="topN"]').text()).toMatch(/>=1|1/)
    expect(w.find('[data-testid="ranking-problems"]').text()).toContain('1 problem')
    expect(w.find('[data-testid="ranking-save"]').attributes('disabled')).toBeDefined()
    await topN.setValue('25')
    expect(w.find('[data-testid="ranking-problems"]').exists()).toBe(false)
    await w.find('[data-testid="ranking-save"]').trigger('click')
    await flushPromises()
    expect(updatePreset).toHaveBeenCalledWith(
      3,
      expect.objectContaining({ name: 'My lab' }),
      expect.objectContaining({ description: [null] })
    )
    expect(w.find('[data-testid="ranking-saved"]').text()).toContain('My lab')
  })

  it('offers no Save, also not by keyboard, while another version is stored', async () => {
    const w = await mountDialog(3)
    await w.find('[data-problem-key="topN"] input').setValue('25')
    updatePreset.mockRejectedValue(refusalOf({ name: ['My lab'] }, { name: 'Theirs' }))
    presets.value = presets.value.map((p) => (p.id === 3 ? { ...p, name: 'Theirs' } : p))
    await w.find('[data-testid="ranking-save"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="comment-conflict"]').text()).toContain('Theirs')
    expect(w.find('[data-testid="ranking-save"]').attributes('disabled')).toBeDefined()
    await w
      .find('[data-testid="shortlist-ranking-dialog"]')
      .trigger('keydown', { key: 's', ctrlKey: true })
    await flushPromises()
    expect(updatePreset).toHaveBeenCalledOnce()
  })

  it('takes the gnomAD AF in percent, with a comma or a point, and saves the fraction', async () => {
    const w = await mountDialog(3)
    const field = w.find('[data-problem-key="baseFilters.maxGnomadAf"]')
    const af = field.find('input')
    expect(af.element.value).toBe('1') // stored 0.01
    expect(field.find('.v-text-field__suffix').text()).toBe('%')

    await af.setValue('0,5')
    await w.find('[data-testid="ranking-save"]').trigger('click')
    await flushPromises()
    expect(updatePreset.mock.calls[0][1].filterJson.shortlist.baseFilters.maxGnomadAf).toBe(0.005)
  })

  it('does not save unusable AF text as "no limit"; another ranking starts clean', async () => {
    const noLimit = { ...config(), baseFilters: { consequences: ['HIGH'] } }
    presets.value.push(preset(4, 'No AF limit', noLimit, false))
    window.confirm = () => true
    const w = await mountDialog(3)
    const field = () => w.find('[data-problem-key="baseFilters.maxGnomadAf"]')
    await w.find('[data-problem-key="topN"] input').setValue('25') // something to save
    await field().find('input').setValue('1,000.5')
    expect(w.find('[data-testid="ranking-save"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-testid="ranking-problems"]').text()).toContain('1 problem')

    await w
      .findAll('[data-testid="ranking-list"] .v-list-item')
      .find((i) => i.text().includes('No AF limit'))!
      .trigger('click')
    await flushPromises()
    expect(field().find('input').element.value).toBe('')
    expect(field().text()).not.toContain('Enter a plain number')
  })

  it('keeps Save off for unusable points, also when their group is closed', async () => {
    const w = await mountDialog(3)
    const group = () => w.findAll('[data-testid="ranking-group"]')[0]
    await group().find('button').trigger('click')
    await flushPromises()
    await w.find('[data-problem-key="topN"] input').setValue('25')
    await group().find('.points-input input').setValue('1x')
    await group().find('button').trigger('click')
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(group().text()).toContain('1 problem')
    expect(w.find('[data-testid="ranking-save"]').attributes('disabled')).toBeDefined()
  })

  it('takes rule points with a decimal comma', async () => {
    const w = await mountDialog(3)
    await w.findAll('[data-testid="ranking-group"] button')[0].trigger('click')
    await flushPromises()
    const points = w.find('.points-input input')
    await points.setValue('-1,5')
    expect(w.find('[data-testid="ranking-problems"]').exists()).toBe(false)
    await points.trigger('blur')
    expect((points.element as HTMLInputElement).value).toBe('-1.5')
  })

  it('reorders rules with the keyboard-operable buttons and keeps the reference last', async () => {
    const w = await mountDialog(3)
    await w.findAll('[data-testid="ranking-group"] button')[0].trigger('click') // open "Population frequency"
    await flushPromises()
    const before = ruleIds(w)
    expect(before).toHaveLength(5)
    await w.findAll('[data-testid="rule-move-down"]')[0].trigger('click')
    const labels = w
      .findAll('[data-testid="ranking-rule-row"] input')
      .map((i) => (i.element as HTMLInputElement).value)
    expect(labels[0]).toBe('AF < 0.001 %')
    expect(w.find('[data-testid="ranking-announcement"]').text()).toBe(
      'Not in gnomAD moved to position 2'
    )
    // the reference row has no move buttons
    expect(
      w.findAll('[data-testid="ranking-rule-row"]')[4].find('[data-testid="rule-move-up"]').exists()
    ).toBe(false)
  })

  it('adds a group with an editable rule and a pinned reference', async () => {
    const w = await mountDialog(3)
    const groups = w.findAll('[data-testid="ranking-group"]').length
    await w.find('[data-testid="group-add"]').trigger('click')
    await flushPromises()
    expect(w.findAll('[data-testid="ranking-group"]')).toHaveLength(groups + 1)
    expect(w.find('[data-testid="ranking-problems"]').exists()).toBe(false)
  })

  it('asks for an open case before previewing', async () => {
    const w = await mountDialog(3)
    expect(w.find('[data-testid="ranking-preview"]').exists()).toBe(false)
    await w.find('[data-testid="ranking-preview-toggle"]').trigger('click')
    expect(w.find('[data-testid="ranking-preview"]').text()).toContain('Open a case')
    expect(w.find('[data-testid="ranking-preview-run"]').exists()).toBe(false)
  })

  it('hides editing for read-only accounts', async () => {
    canWrite.value = false
    const w = await mountDialog(3)
    expect(w.find('[data-testid="ranking-save"]').exists()).toBe(false)
    expect(w.find('[data-testid="ranking-new"]').exists()).toBe(false)
  })

  it('toggles considerPhasing in the candidate gate and persists it (#637)', async () => {
    const w = await mountDialog(3)
    const toggle = w.find('[data-testid="ranking-consider-phasing"] input')
    expect((toggle.element as HTMLInputElement).checked).toBe(false)
    await toggle.setValue(true)
    await w.find('[data-testid="ranking-save"]').trigger('click')
    await flushPromises()
    expect(updatePreset).toHaveBeenCalledWith(
      3,
      expect.objectContaining({
        filterJson: {
          shortlist: expect.objectContaining({
            baseFilters: expect.objectContaining({ considerPhasing: true })
          })
        }
      }),
      expect.anything()
    )
  })

  it('says that somebody deleted the ranking, and keeps the changes in a copy', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    const w = await mountDialog(3)
    const name = () => w.find<HTMLInputElement>('[data-problem-key="name"] input')
    await name().setValue('Mine')
    presets.value = presets.value.filter((p) => p.id !== 3)
    updatePreset.mockImplementation(async () => {
      throw refusalOf({ name: ['My lab'] }, null, { name: 'Mine' })
    })
    await w.find('[data-testid="ranking-save"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="deleted-notice"]').text()).toContain(
      'This ranking was deleted meanwhile and can no longer be saved. Copy it'
    )
    expect(name().element.value).toBe('Mine')
    expect(w.find('[data-testid="ranking-save"]').attributes('disabled')).toBeDefined()

    await w.find('[data-testid="ranking-duplicate"]').trigger('click')
    expect(confirm).not.toHaveBeenCalled()
    expect(name().element.value).toContain('Mine')
    expect(w.find('[data-testid="deleted-notice"]').exists()).toBe(false)
    expect(w.find('[data-testid="ranking-save"]').attributes('disabled')).toBeUndefined()
  })
})
