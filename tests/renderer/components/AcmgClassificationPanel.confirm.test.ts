import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AcmgClassificationPanel from '../../../src/renderer/src/components/AcmgClassificationPanel.vue'
import AcmgEvidenceGrid from '../../../src/renderer/src/components/acmg/AcmgEvidenceGrid.vue'
import AcmgSummaryBar from '../../../src/renderer/src/components/acmg/AcmgSummaryBar.vue'
import { AppStateKey } from '../../../src/renderer/src/composables/useAppState'
import { untilRead } from '../helpers/read-pause'
import { isInputFocused } from '../../../src/renderer/src/composables/useTableKeyboardNav'

const vuetify = createVuetify({ components, directives })

function mountPanel() {
  return mount(AcmgClassificationPanel, {
    props: { evidenceJson: null, storedClassification: null, variantData: null },
    global: { plugins: [vuetify] }
  })
}

describe('AcmgClassificationPanel confirm step', () => {
  it('keeps criterion clicks as a draft until Apply', async () => {
    const wrapper = mountPanel()
    const grid = wrapper.findAllComponents(AcmgEvidenceGrid)[0]
    grid.vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()

    expect(wrapper.emitted('change')).toBeUndefined()
    const bar = wrapper.find('[data-testid="acmg-apply-bar"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('PVS1')

    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    const change = wrapper.emitted('change')?.[0]?.[0] as { evidenceJson: string }
    expect(JSON.parse(change.evidenceJson).pathogenic[0].code).toBe('PVS1')
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
  })

  it('an override is applied only with a reason, which is saved with it (#567)', async () => {
    const wrapper = mountPanel()
    wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()
    wrapper.findComponent(AcmgSummaryBar).vm.$emit('override', 'Benign')
    await wrapper.vm.$nextTick()

    const apply = wrapper.find('[data-testid="acmg-apply"]')
    expect(apply.attributes('disabled')).toBeDefined()
    await apply.trigger('click')
    expect(wrapper.emitted('change')).toBeUndefined()

    await wrapper.find('[data-testid="acmg-override-reason"] textarea').setValue('Segregation')
    expect(wrapper.find('[data-testid="acmg-apply"]').attributes('disabled')).toBeUndefined()
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    const change = wrapper.emitted('change')?.[0]?.[0] as {
      classification: string
      evidenceJson: string
    }
    expect(change.classification).toBe('Benign')
    expect(JSON.parse(change.evidenceJson)).toMatchObject({
      is_override: true,
      override_reason: 'Segregation'
    })
  })

  it('a stored class survives opening contradictory evidence; the new class is only a draft', async () => {
    const code = (name: string, strength: string) => ({
      code: name,
      strength,
      confirmed: true,
      auto_suggested: false
    })
    const evidenceJson = JSON.stringify({
      pathogenic: [code('PVS1', 'very_strong'), code('PS1', 'strong')],
      benign: [code('BP4', 'supporting'), code('BP7', 'supporting')],
      notes: '',
      calculated_classification: 'Pathogenic', // saved before contradictory evidence was VUS
      is_override: false
    })
    const wrapper = mountPanel()
    await wrapper.setProps({ evidenceJson, storedClassification: 'Pathogenic' })
    expect(wrapper.find('[data-testid="acmg-contradictory"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
    expect(wrapper.emitted('change')).toBeUndefined()

    // Removing one of the two benign criteria resolves the contradiction.
    wrapper.findAllComponents(AcmgEvidenceGrid)[1].vm.$emit('code-click', 'BP7')
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="acmg-contradictory"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').text()).toContain('Pathogenic')
  })

  it('a criterion chosen while the class is saved stays a draft; nothing is saved twice', async () => {
    const answers: Array<(saved: boolean) => void> = []
    const save = vi.fn(() => new Promise<boolean>((resolve) => answers.push(resolve)))
    const wrapper = mountPanel()
    await wrapper.setProps({ save } as never)
    const [pathogenic] = wrapper.findAllComponents(AcmgEvidenceGrid)
    pathogenic.vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    pathogenic.vm.$emit('code-click', 'PM2')
    await wrapper.vm.$nextTick()
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    expect(save).toHaveBeenCalledOnce()

    answers[0](true)
    await flushPromises()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').text()).toContain('PM2')
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    expect(save).toHaveBeenCalledTimes(2)
    const [draft] = save.mock.calls[1] as unknown as [{ evidenceJson: string }]
    expect(JSON.parse(draft.evidenceJson).pathogenic).toHaveLength(2)
    answers[1](false)
    await flushPromises()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').text()).toContain('PM2')
  })

  it('an unsaved note keeps a class picked by its chip meanwhile', async () => {
    const wrapper = mountPanel()
    await wrapper.setProps({ storedClassification: 'Pathogenic' })
    await wrapper.findAll('textarea:not([aria-hidden])').at(-1)!.setValue('discussed')
    await wrapper.setProps({ storedClassification: 'Benign' })

    expect(wrapper.find('[data-testid="acmg-class-change"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="acmg-conflict"]').exists()).toBe(false)
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    expect(wrapper.emitted('change')?.[0]?.[0]).toMatchObject({ classification: 'Benign' })
  })

  describe('another user classified the variant while a draft is open', () => {
    const evidence = (code: string, strength: string): string =>
      JSON.stringify({ pathogenic: [{ code, strength, confirmed: true }], benign: [], notes: '' })
    const conflict = (w: ReturnType<typeof mountPanel>) => w.find('[data-testid="acmg-conflict"]')

    async function draftThenChange() {
      const wrapper = mountPanel()
      wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
      await wrapper.vm.$nextTick()
      expect(conflict(wrapper).exists()).toBe(false)
      await wrapper.setProps({
        evidenceJson: evidence('PS1', 'strong'),
        storedClassification: 'Likely pathogenic'
      })
      return wrapper
    }

    it('the draft stays, and what it would replace is named first', async () => {
      const wrapper = await draftThenChange()
      expect(conflict(wrapper).text()).toBe(
        'This variant was changed meanwhile. Stored now: Likely pathogenic, with PS1 (strong).'
      )
      // A click aimed at Apply, or made before the text could be read, replaces nothing.
      const button = (id: string) => wrapper.find<HTMLButtonElement>(`[data-testid="${id}"]`)
      expect(button('acmg-apply').text()).toBe('Apply classification')
      expect(button('acmg-apply').element.disabled).toBe(true)
      expect(button('acmg-replace').element.disabled).toBe(true)
      await wrapper.vm.applyPending()
      expect(wrapper.emitted('change')).toBeUndefined()

      await untilRead()
      await button('acmg-replace').trigger('click')
      const change = wrapper.emitted('change')?.[0]?.[0] as { evidenceJson: string }
      expect(JSON.parse(change.evidenceJson).pathogenic).toMatchObject([{ code: 'PVS1' }])
    })

    // The button that is switched off would drop the focus to the page.
    it('the text takes the focus over from Apply', async () => {
      const wrapper = mountPanel()
      document.body.append(wrapper.element)
      wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
      await wrapper.vm.$nextTick()
      wrapper.find<HTMLElement>('[data-testid="acmg-apply"]').element.focus()
      await wrapper.setProps({ storedClassification: 'Likely pathogenic' })
      expect(document.activeElement).toBe(conflict(wrapper).element)
      wrapper.unmount()
    })

    it('or the stored evidence is taken over', async () => {
      const wrapper = await draftThenChange()
      await wrapper.find('[data-testid="acmg-discard"]').trigger('click')
      expect(wrapper.emitted('change')).toBeUndefined()
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
      expect(wrapper.text()).toContain('PS1')

      // The next draft starts from it: no conflict.
      wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PM2')
      await wrapper.vm.$nextTick()
      expect(wrapper.find('[data-testid="acmg-apply"]').text()).toBe('Apply classification')
    })
  })

  it('Discard reverts the draft without writing', async () => {
    const wrapper = mountPanel()
    wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()
    await wrapper.find('[data-testid="acmg-discard"]').trigger('click')
    expect(wrapper.emitted('change')).toBeUndefined()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
  })

  it('toggling a criterion on and off again leaves nothing pending', async () => {
    const wrapper = mountPanel()
    const grid = wrapper.findAllComponents(AcmgEvidenceGrid)[0]
    grid.vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()
    grid.vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
  })

  // The save itself explains a missing answer; "Failed" would be untrue.
  it('a draft that is stored after all is no draft any more, and nothing is said to have failed', async () => {
    const showSnack = vi.fn()
    let sent: { classification: string; evidenceJson: string } | undefined
    const wrapper = mount(AcmgClassificationPanel, {
      props: {
        evidenceJson: null,
        storedClassification: null,
        variantData: null,
        save: async (draft: { classification: string; evidenceJson: string }) => {
          sent = draft
          return false
        }
      } as never,
      global: { plugins: [vuetify], provide: { [AppStateKey as symbol]: { showSnack } } }
    })
    wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
    await flushPromises()
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(true)
    expect(showSnack).not.toHaveBeenCalled()

    await wrapper.setProps({
      evidenceJson: sent!.evidenceJson,
      storedClassification: sent!.classification
    } as never)
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
  })

  it('nor is a draft that was stored, and read again, before the save gave up', async () => {
    const wrapper = mountPanel()
    const save = async (d: { classification: string; evidenceJson: string }): Promise<boolean> => {
      await wrapper.setProps({
        evidenceJson: d.evidenceJson,
        storedClassification: d.classification
      } as never)
      return false
    }
    await wrapper.setProps({ save } as never)
    wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
    await flushPromises()
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
  })

  it('keeps the draft pending when the save fails and rolls back', async () => {
    const wrapper = mountPanel()
    // A failed write shows its optimistic evidence, then restores the previous one.
    const save = async (draft: { evidenceJson: string }): Promise<boolean> => {
      await wrapper.setProps({ evidenceJson: draft.evidenceJson })
      await wrapper.setProps({ evidenceJson: null })
      return false
    }
    await wrapper.setProps({ save })
    wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()

    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    await flushPromises()

    const bar = wrapper.find('[data-testid="acmg-apply-bar"]')
    expect(bar.exists()).toBe(true)
    expect(bar.text()).toContain('PVS1')
  })

  describe('leaving with an unsaved draft', () => {
    type Leave = { confirmLeave: () => Promise<boolean> | null }
    const click = (id: string): void =>
      document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click()

    async function draftPanel(save?: () => Promise<boolean>) {
      const wrapper = mount(AcmgClassificationPanel, {
        props: { evidenceJson: null, storedClassification: null, variantData: null, save },
        global: { plugins: [vuetify] },
        attachTo: document.body
      })
      wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
      await wrapper.vm.$nextTick()
      return wrapper
    }

    it('does not prompt without a draft', () => {
      const wrapper = mountPanel()
      expect((wrapper.vm as unknown as Leave).confirmLeave()).toBeNull()
    })

    it('does not prompt for unconfirmed suggestions alone', async () => {
      const wrapper = mount(AcmgClassificationPanel, {
        props: { evidenceJson: null, variantData: { gnomad_af: 0.2, cadd: 30 } as never },
        global: { plugins: [vuetify] },
        attachTo: document.body
      })
      const suggest = wrapper.findAll('button').find((b) => b.text().includes('Auto-suggest'))!
      await suggest.trigger('click')
      expect((wrapper.vm as unknown as { pending: unknown }).pending).not.toBeNull()
      expect((wrapper.vm as unknown as Leave).confirmLeave()).toBeNull()
      wrapper.unmount()
    })

    it('Apply saves the draft, then lets the selection change', async () => {
      const saved: string[] = []
      const wrapper = await draftPanel(async () => {
        saved.push('saved')
        return true
      })
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      expect(document.querySelector('[data-testid="acmg-leave-prompt"]')).not.toBeNull()

      click('acmg-leave-apply')

      expect(await leave).toBe(true)
      expect(saved).toEqual(['saved'])
      wrapper.unmount()
    })

    it('Apply does not replace what somebody else stored meanwhile; its own button does', async () => {
      const saved = vi.fn(async () => true)
      const wrapper = await draftPanel(saved)
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.setProps({ storedClassification: 'Likely pathogenic' })
      const button = (id: string) =>
        document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!
      expect(button('acmg-leave-apply').disabled).toBe(true)
      expect(button('acmg-leave-replace').disabled).toBe(true)
      await untilRead()
      expect(button('acmg-leave-apply').disabled).toBe(true)
      click('acmg-leave-replace')
      expect(await leave).toBe(true)
      expect(saved).toHaveBeenCalledOnce()
      wrapper.unmount()
    })

    it('stays when the applied save fails', async () => {
      const wrapper = await draftPanel(async () => false)
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      click('acmg-leave-apply')
      expect(await leave).toBe(false)
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(true)
      wrapper.unmount()
    })

    it('Discard drops the draft and leaves', async () => {
      const wrapper = await draftPanel()
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      click('acmg-leave-discard')
      expect(await leave).toBe(true)
      expect(wrapper.emitted('change')).toBeUndefined()
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
      wrapper.unmount()
    })

    it('Cancel and Escape keep the draft and stay', async () => {
      const wrapper = await draftPanel()
      const viaButton = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      click('acmg-leave-cancel')
      expect(await viaButton).toBe(false)

      const viaEscape = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      const outer = vi.fn()
      window.addEventListener('keydown', outer)
      document
        .querySelector('[data-testid="acmg-leave-prompt"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      window.removeEventListener('keydown', outer)
      expect(await viaEscape).toBe(false)
      // Escape must not also reach the details panel's and the table's own Escape handlers.
      expect(outer).not.toHaveBeenCalled()
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(true)
      wrapper.unmount()
    })

    it('switches the table row shortcuts off while the prompt is open', async () => {
      const wrapper = await draftPanel()
      expect(isInputFocused()).toBe(false)
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      // s / c / a, the arrows and Enter all bail out on this check.
      expect(isInputFocused()).toBe(true)
      click('acmg-leave-cancel')
      await leave
      await wrapper.vm.$nextTick()
      expect(isInputFocused()).toBe(false)
      wrapper.unmount()
    })

    it('a rejected save answers "stay" instead of holding the selection forever', async () => {
      const wrapper = await draftPanel(() => Promise.reject(new Error('write failed')))
      wrapper.vm.$.appContext.config.errorHandler = () => {}
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      click('acmg-leave-apply')
      expect(await Promise.race([leave, flushPromises().then(() => 'held')])).toBe(false)
      wrapper.unmount()
    })

    it('a double click on Apply saves once', async () => {
      const save = vi.fn(async () => true)
      const wrapper = await draftPanel(save)
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()
      const apply = document.querySelector<HTMLElement>('[data-testid="acmg-leave-apply"]')!
      apply.click()
      apply.click()
      expect(await leave).toBe(true)
      expect(save).toHaveBeenCalledTimes(1)
      wrapper.unmount()
    })

    it('an evidence reload for the same variant keeps the draft and the prompt', async () => {
      const wrapper = await draftPanel()
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()

      // A late annotation load: the saved evidence arrives while the prompt is open.
      await wrapper.setProps({ evidenceJson: JSON.stringify({ pathogenic: [], benign: [] }) })

      expect(await Promise.race([leave, flushPromises().then(() => 'asking')])).toBe('asking')
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').text()).toContain('PVS1')
      click('acmg-leave-cancel')
      expect(await leave).toBe(false)
      wrapper.unmount()
    })

    it('another variant still drops the draft and lets the selection change', async () => {
      const wrapper = await draftPanel()
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.setProps({ variantData: { gnomad_af: null, cadd: null, clinvar: null } })
      expect(await leave).toBe(true)
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
      wrapper.unmount()
    })

    it('same variantKey with updated variantData preserves draft (#660)', async () => {
      const wrapper = mount(AcmgClassificationPanel, {
        props: {
          evidenceJson: null,
          variantData: { gnomad_af: null, cadd: null, clinvar: null },
          variantKey: 'case-1:chr1:100:A:G'
        },
        global: { plugins: [vuetify] },
        attachTo: document.body
      })
      wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
      await wrapper.vm.$nextTick()
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()

      // Late annotations resolve for the same variant (variantKey matches)
      await wrapper.setProps({
        variantData: { gnomad_af: 0.001, cadd: 28, clinvar: null, revel: 0.8 },
        variantKey: 'case-1:chr1:100:A:G'
      })

      expect(await Promise.race([leave, flushPromises().then(() => 'asking')])).toBe('asking')
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').text()).toContain('PVS1')
      click('acmg-leave-cancel')
      expect(await leave).toBe(false)
      wrapper.unmount()
    })

    it('preserves unblurred typed notes across same-variant refresh (#660)', async () => {
      const wrapper = mount(AcmgClassificationPanel, {
        props: {
          evidenceJson: null,
          variantData: { gnomad_af: null, cadd: null, clinvar: null },
          variantKey: 'case-1:chr1:100:A:G'
        },
        global: { plugins: [vuetify] },
        attachTo: document.body
      })
      wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
      await wrapper.vm.$nextTick()

      // Type notes into textarea WITHOUT triggering blur
      const textarea = wrapper.find('textarea')
      await textarea.setValue('Unblurred clinical note')

      // Late annotations / same variant refresh arrives
      await wrapper.setProps({
        variantData: { gnomad_af: 0.001, cadd: 28, clinvar: null },
        variantKey: 'case-1:chr1:100:A:G'
      })
      await flushPromises()

      const vm = wrapper.vm as unknown as {
        pending: { evidenceJson: string } | null
        notes: string
      }
      expect(vm.notes).toBe('Unblurred clinical note')
      expect(vm.pending?.evidenceJson).toContain('Unblurred clinical note')
      expect(vm.pending?.evidenceJson).toContain('PVS1')
      wrapper.unmount()
    })

    it('changing variantKey drops draft and settles leave prompt (#660)', async () => {
      const wrapper = mount(AcmgClassificationPanel, {
        props: {
          evidenceJson: null,
          variantData: { gnomad_af: null, cadd: null, clinvar: null },
          variantKey: 'case-1:chr1:100:A:G'
        },
        global: { plugins: [vuetify] },
        attachTo: document.body
      })
      wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
      await wrapper.vm.$nextTick()
      const leave = (wrapper.vm as unknown as Leave).confirmLeave()
      await wrapper.vm.$nextTick()

      // Navigated to another variant (variantKey changes)
      await wrapper.setProps({
        variantData: { gnomad_af: null, cadd: null, clinvar: null },
        variantKey: 'case-1:chr2:200:C:T'
      })

      expect(await leave).toBe(true)
      expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)
      wrapper.unmount()
    })
  })

  it('exposes applySuggestions method which applies suggestions from variantData (#685)', async () => {
    const wrapper = mount(AcmgClassificationPanel, {
      props: {
        evidenceJson: null,
        variantData: { gnomad_af: 0.000001, cadd: 28, clinvar: 'Pathogenic' }
      },
      global: { plugins: [vuetify] }
    })
    const vm = wrapper.vm as unknown as { applySuggestions: () => void; pending: unknown }
    expect(vm.pending).toBeNull()
    vm.applySuggestions()
    await wrapper.vm.$nextTick()
    expect(vm.pending).not.toBeNull()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(true)
  })

  it('stale save resolution after A -> B -> A navigation does not wipe new draft (#660)', async () => {
    let resolveFirstSave!: (val: boolean) => void
    const firstSavePromise = new Promise<boolean>((resolve) => {
      resolveFirstSave = resolve
    })

    let callCount = 0
    const saveMock = vi.fn(() => {
      callCount++
      if (callCount === 1) {
        return firstSavePromise
      }
      return Promise.resolve(true)
    })

    const wrapper = mount(AcmgClassificationPanel, {
      props: {
        evidenceJson: null,
        variantData: { gnomad_af: null, cadd: null, clinvar: null },
        variantKey: 'case-1:chr1:100:A:G',
        save: saveMock
      },
      global: { plugins: [vuetify] }
    })

    // Edit variant A (stage PVS1)
    wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PVS1')
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(true)

    // Trigger save on variant A (in-flight)
    await wrapper.find('[data-testid="acmg-apply"]').trigger('click')
    expect(saveMock).toHaveBeenCalledTimes(1)

    // Navigate A -> B
    await wrapper.setProps({
      evidenceJson: null,
      variantData: { gnomad_af: null, cadd: null, clinvar: null },
      variantKey: 'case-1:chr2:200:C:T'
    })
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(false)

    // Navigate B -> A
    await wrapper.setProps({
      evidenceJson: null,
      variantData: { gnomad_af: null, cadd: null, clinvar: null },
      variantKey: 'case-1:chr1:100:A:G'
    })
    await wrapper.vm.$nextTick()

    // Start a new draft on variant A (stage PS1)
    wrapper.findAllComponents(AcmgEvidenceGrid)[0].vm.$emit('code-click', 'PS1')
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').text()).toContain('PS1')

    // Now resolve the first in-flight save from the previous epoch
    resolveFirstSave(true)
    await flushPromises()
    await wrapper.vm.$nextTick()

    // The new draft on variant A must NOT be wiped
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="acmg-apply-bar"]').text()).toContain('PS1')
  })
})
