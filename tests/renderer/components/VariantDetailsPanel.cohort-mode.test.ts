import { describe, expect, it } from 'vitest'
import { shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import VariantDetailsPanel from '../../../src/renderer/src/components/VariantDetailsPanel.vue'
import TranscriptSection from '../../../src/renderer/src/components/TranscriptSection.vue'
import ExtensionDetailsSection from '../../../src/renderer/src/components/variant-details/ExtensionDetailsSection.vue'
import { installCapabilities } from '../helpers/capabilities'

const vuetify = createVuetify({ components, directives })

const ASYNC_STUBS = Object.fromEntries(
  [
    'ExternalLinksSection',
    'CommentsSection',
    'TagsSection',
    'AcmgClassificationPanel',
    'ActivityLogPanel',
    'ProteinVisualizationModal',
    'ProteinViewUnavailableDialog',
    'ExtensionDetailsSection'
  ].map((name) => [name, { name, template: '<div />' }])
)

describe('VariantDetailsPanel cohort mode (#503)', () => {
  it('renders the call context only for cohort rows of type sv (#539)', () => {
    setActivePinia(createPinia())
    installCapabilities({ runtime: 'desktop', role: 'user' })
    const cohortVariant = {
      chr: '1',
      pos: 100,
      ref: 'N',
      alt: '<DEL>',
      variant_type: 'sv',
      genome_build: 'GRCh38'
    }
    const wrapper = shallowMount(VariantDetailsPanel, {
      props: {
        open: true,
        variant: cohortVariant as never,
        caseId: null,
        mode: 'cohort'
      },
      global: {
        plugins: [vuetify],
        renderStubDefaultSlot: true,
        stubs: ASYNC_STUBS
      }
    })
    const section = wrapper.findComponent(ExtensionDetailsSection)
    expect(section.exists()).toBe(true)
    expect(section.attributes('summary-only')).toBe('true')
  })

  it('renders ExtensionDetailsSection for case mode sv variants', () => {
    setActivePinia(createPinia())
    installCapabilities({ runtime: 'desktop', role: 'user' })
    const caseVariant = {
      id: 1,
      chr: '1',
      pos: 100,
      ref: 'N',
      alt: '<DEL>',
      variant_type: 'sv',
      genome_build: 'GRCh38'
    }
    const wrapper = shallowMount(VariantDetailsPanel, {
      props: {
        open: true,
        variant: caseVariant as never,
        caseId: 1,
        mode: 'case'
      },
      global: {
        plugins: [vuetify],
        renderStubDefaultSlot: true,
        stubs: ASYNC_STUBS
      }
    })
    expect(wrapper.findComponent(ExtensionDetailsSection).exists()).toBe(true)
  })

  it('does not offer VEP while the genome build of the variant is unknown', () => {
    setActivePinia(createPinia())
    installCapabilities({ runtime: 'desktop', role: 'user' })
    const transcriptSection = (genomeBuild: string | null) =>
      shallowMount(VariantDetailsPanel, {
        props: {
          open: true,
          variant: {
            chr: '17',
            pos: 41276045,
            ref: 'C',
            alt: 'T',
            genome_build: genomeBuild
          } as never,
          caseId: null,
          mode: 'cohort'
        },
        global: { plugins: [vuetify], renderStubDefaultSlot: true, stubs: ASYNC_STUBS }
      }).findComponent(TranscriptSection)

    expect(transcriptSection('GRCh37').props('fetchVep')).toBeTypeOf('function')
    const unknown = transcriptSection(null)
    expect(unknown.props('fetchVep')).toBeUndefined()
    expect(unknown.props('fetchVepUnavailableReason')).toContain('genome build')
  })
})
