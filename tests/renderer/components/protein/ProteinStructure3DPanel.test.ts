import { describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import ProteinStructure3DPanel from '../../../../src/renderer/src/components/protein/ProteinStructure3DPanel.vue'
import type { ClinVarVariant, LollipopVariant } from '../../../../src/shared/types/protein'

const MolstarViewer = defineComponent({
  setup(_, { expose }) {
    expose({ structureLoaded: true, activeRepresentation: 'cartoon' })
    return () => h('i')
  }
})

async function mountPanel(clinvarVariants: Partial<ClinVarVariant>[]) {
  const wrapper = mount(ProteinStructure3DPanel, {
    props: {
      structureInfo: null,
      variants: [{ proteinPosition: 5, consequenceCategory: 'truncating' } as LollipopVariant],
      clinvarVariants: clinvarVariants as ClinVarVariant[]
    },
    global: {
      plugins: [createVuetify({ components, directives })],
      stubs: { MolstarViewer, StructureControls: true }
    }
  })
  await flushPromises()
  return wrapper
}

const chip = (wrapper: Awaited<ReturnType<typeof mountPanel>>, label: string) =>
  wrapper.findAllComponents({ name: 'VChip' }).find((c) => c.text().startsWith(label))

describe('ProteinStructure3DPanel filter chips', () => {
  it('keeps the chips when nothing matches, so the filter can be undone', async () => {
    const wrapper = await mountPanel([
      { proteinPosition: 10, clinicalSignificance: 'Pathogenic', variantId: 'a', hgvsp: 'p.X10Y' }
    ])
    expect(wrapper.text()).toContain('p.X10Y')
    await chip(wrapper, 'Pathogenic')!.trigger('click')
    expect(wrapper.text()).not.toContain('p.X10Y')
    expect(wrapper.text()).toContain('No variants match the filter.')
    await chip(wrapper, 'Pathogenic')!.trigger('click')
    expect(wrapper.text()).toContain('p.X10Y')
  })

  it('offers the chips when only variants outside the default filter exist', async () => {
    const wrapper = await mountPanel([
      { proteinPosition: 10, clinicalSignificance: 'Benign', variantId: 'a' }
    ])
    expect(chip(wrapper, 'Benign (1)')).toBeDefined()
  })

  it('shows no sidebar without any variant to filter', async () => {
    expect(chip(await mountPanel([]), 'Pathogenic')).toBeUndefined()
  })
})
