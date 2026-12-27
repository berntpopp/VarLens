/**
 * A failed PanelApp or STRING lookup is shown as a failure, never as a search
 * that found nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import PanelAppImportDialog from '../../../../src/renderer/src/components/panels/PanelAppImportDialog.vue'
import StringDbGenerateDialog from '../../../../src/renderer/src/components/panels/StringDbGenerateDialog.vue'
import { ErrorCode } from '../../../../src/shared/types/errors'
import type { PanelAppSearchResponse } from '../../../../src/shared/types/panels'
import { createMockApi } from '../../../utils/mock-api'
import { installCapabilities } from '../../helpers/capabilities'

const vuetify = createVuetify({ components, directives })
const NO_RESULTS = 'No panels found'
const upstreamError = (userMessage: string) => ({
  code: ErrorCode.UNAVAILABLE_UPSTREAM,
  message: 'raw detail',
  userMessage
})

let wrapper: VueWrapper | undefined

beforeEach(() => {
  setActivePinia(createPinia())
  installCapabilities()
  window.api = createMockApi()
  vi.useFakeTimers()
})

afterEach(() => {
  wrapper?.unmount()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

async function searchPanelApp(answer: unknown): Promise<string> {
  vi.mocked(window.api.panels.searchPanelApp).mockResolvedValue(answer as PanelAppSearchResponse)
  wrapper = mount(PanelAppImportDialog, {
    props: { modelValue: true },
    global: { plugins: [vuetify] },
    attachTo: document.body
  })
  wrapper.findComponent({ name: 'VTextField' }).vm.$emit('update:modelValue', 'kidney')
  await flushPromises()
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()
  return document.body.textContent ?? ''
}

describe('PanelAppImportDialog', () => {
  it('says that nothing was found only when the search worked', async () => {
    expect(await searchPanelApp({ results: [], failures: [] })).toContain(NO_RESULTS)
  })

  it('shows a failed search as an error', async () => {
    const text = await searchPanelApp(upstreamError('PanelApp UK could not be reached.'))

    expect(text).toContain('PanelApp UK could not be reached.')
    expect(text).not.toContain(NO_RESULTS)
  })

  it('lists the panels of one region and names the one that failed', async () => {
    const text = await searchPanelApp({
      results: [
        {
          id: 1,
          name: 'Renal tubulopathies',
          version: '2.1',
          disease_group: '',
          disease_sub_group: '',
          status: 'public',
          relevant_disorders: [],
          stats: { number_of_genes: 60 },
          types: [],
          region: 'uk'
        }
      ],
      failures: [{ region: 'aus', message: 'PanelApp Australia did not answer in time.' }]
    })

    expect(text).toContain('Renal tubulopathies')
    expect(text).toContain('PanelApp Australia did not answer in time.')
  })
})

describe('StringDbGenerateDialog', () => {
  it('shows a failed lookup and stays open', async () => {
    vi.mocked(window.api.panels.generateStringDb).mockResolvedValue(
      upstreamError('STRING did not answer in time.')
    )
    wrapper = mount(StringDbGenerateDialog, {
      props: { modelValue: true },
      global: { plugins: [vuetify] },
      attachTo: document.body
    })
    wrapper.findComponent({ name: 'VTextarea' }).vm.$emit('update:modelValue', 'BRCA1')
    await flushPromises()
    const generate = [...document.body.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Generate'
    )
    generate!.click()
    await flushPromises()

    expect(document.body.textContent).toContain('STRING did not answer in time.')
    expect(wrapper.emitted('generated')).toBeUndefined()
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })
})
