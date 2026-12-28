import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import ExternalLinksSection from '../../../src/renderer/src/components/ExternalLinksSection.vue'
import { useExternalLinksStore } from '../../../src/renderer/src/stores/externalLinksStore'
import { installCapabilities } from '../helpers/capabilities'

vi.mock('../../../src/renderer/src/services/LogService', () => ({
  logService: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}))

const vuetify = createVuetify({ components, directives })

const baseVariant = {
  id: 1,
  case_id: 1,
  chr: 'chr17',
  pos: 43051399,
  ref: 'T',
  alt: 'A',
  gene_symbol: 'BRCA1',
  omim_mim_number: '113705',
  variant_type: 'snv'
}

const cohortVariant = {
  chr: '7',
  pos: 117559590,
  ref: 'A',
  alt: 'G',
  variant_type: 'snv',
  genome_build: 'GRCh37',
  gene_symbol: 'CFTR',
  omim_id: '602421'
}

describe('ExternalLinksSection — genome build and OMIM links', () => {
  const openExternal = vi.fn()
  const updateDomains = vi.fn()
  let wrapper: VueWrapper | undefined

  beforeEach(() => {
    localStorage.clear()
    openExternal.mockReset().mockResolvedValue({ success: true })
    updateDomains.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { shell: { openExternal, updateDomains } }
    })
    setActivePinia(createPinia())
    installCapabilities({ runtime: 'desktop', role: 'user' })
  })

  afterEach(() => {
    wrapper?.unmount()
    delete (window as { api?: unknown }).api
  })

  it('uses props.genomeBuild over store fallback for gnomAD, UCSC, and Ensembl', async () => {
    const store = useExternalLinksStore()
    store.setGenomeBuild('GRCh37')

    wrapper = mount(ExternalLinksSection, {
      props: { variant: baseVariant as never, genomeBuild: 'GRCh38' },
      global: { plugins: [vuetify] }
    })

    await wrapper.find('[aria-label="Open gnomAD"]').trigger('click')
    await wrapper.find('[aria-label="Open UCSC"]').trigger('click')
    await wrapper.find('[aria-label="Open Ensembl"]').trigger('click')
    await flushPromises()

    expect(openExternal).toHaveBeenNthCalledWith(
      1,
      'https://gnomad.broadinstitute.org/variant/17-43051399-T-A?dataset=gnomad_r4'
    )
    expect(openExternal).toHaveBeenNthCalledWith(
      2,
      'https://genome.ucsc.edu/cgi-bin/hgTracks?db=hg38&position=chr17%3A43051374-43051424'
    )
    expect(openExternal).toHaveBeenNthCalledWith(
      3,
      'https://www.ensembl.org/Homo_sapiens/Location/View?r=17:43051374-43051424'
    )
  })

  it('renders custom MIM link with name label for Variant and CohortVariant and hides when null', async () => {
    const store = useExternalLinksStore()
    store.addCustomLink({
      name: 'OMIM Entry',
      urlTemplate: 'https://omim.org/entry/{mim_number}',
      column: 'virtual',
      requiredFields: ['mim_number'],
      enabled: true
    })

    // Case Variant with omim_mim_number
    wrapper = mount(ExternalLinksSection, {
      props: { variant: baseVariant as never, genomeBuild: 'GRCh38' },
      global: { plugins: [vuetify] }
    })

    const labels = wrapper.findAll('.external-link-label').map((el) => el.text())
    expect(labels).toContain('OMIM Entry')
    const customId = store.links.find((l) => l.name === 'OMIM Entry')!.id
    expect(labels).not.toContain(customId)

    await wrapper.find('[aria-label="Open OMIM Entry"]').trigger('click')
    await flushPromises()
    expect(openExternal).toHaveBeenCalledWith('https://omim.org/entry/113705')

    // CohortVariant with omim_id and its own genome_build (GRCh37)
    openExternal.mockClear()
    await wrapper.setProps({ variant: cohortVariant as never, genomeBuild: null })
    await wrapper.find('[aria-label="Open OMIM Entry"]').trigger('click')
    await wrapper.find('[aria-label="Open Ensembl"]').trigger('click')
    await flushPromises()

    expect(openExternal).toHaveBeenNthCalledWith(1, 'https://omim.org/entry/602421')
    expect(openExternal).toHaveBeenNthCalledWith(
      2,
      'https://grch37.ensembl.org/Homo_sapiens/Location/View?r=7:117559565-117559615'
    )

    // Null MIM number hides the custom link
    await wrapper.setProps({
      variant: { ...baseVariant, omim_mim_number: null } as never,
      genomeBuild: 'GRCh38'
    })
    expect(wrapper.find('[aria-label="Open OMIM Entry"]').exists()).toBe(false)
  })
})
