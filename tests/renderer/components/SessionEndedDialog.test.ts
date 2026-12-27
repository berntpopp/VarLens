/** The session ends (signed out in another tab, expired, deactivated) while the user works. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AppDialogHost from '../../../src/renderer/src/components/AppDialogHost.vue'
import { AppStateKey, createAppState } from '../../../src/renderer/src/composables/useAppState'
import { sessionEnded } from '../../../src/web/client/session-ended'
import { createMockApi } from '../../utils/mock-api'
import { createQueryPinia } from '../helpers/with-queries'

describe('the session is over', () => {
  let wrapper: VueWrapper
  const reload = vi.fn()

  beforeEach(async () => {
    reload.mockClear()
    vi.stubGlobal('location', { ...window.location, reload })
    window.api = createMockApi() as unknown as typeof window.api
    const Page = defineComponent(() => () => [
      h('textarea', { id: 'comment' }),
      h('input', { id: 'search', type: 'text' }),
      h('div', { class: 'v-dialog' }, [
        h('label', { for: 'name' }, 'Panel name'),
        h('input', { id: 'name', type: 'text' }),
        h('input', { id: 'password', type: 'password' })
      ])
    ])
    wrapper = mount(defineComponent({ render: () => [h(AppDialogHost), h(Page)] }), {
      global: {
        plugins: [createVuetify({ components, directives }), createQueryPinia()],
        provide: { [AppStateKey as symbol]: createAppState() },
        stubs: {
          ImportWizard: true,
          AppSnackbar: true,
          DisclaimerDialog: { template: '<div />', methods: { checkAndShow: () => undefined } }
        }
      },
      attachTo: document.body
    })
    await flushPromises()
  })
  afterEach(() => {
    wrapper.unmount()
    vi.unstubAllGlobals()
  })

  function type(id: string, text: string): void {
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!
    el.value = text
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const dialog = () => document.querySelector('[data-testid="session-ended"]')
  const handedBack = () => dialog()?.querySelector<HTMLTextAreaElement>('textarea')?.value

  it('loads the page again when nothing was typed', async () => {
    type('search', 'TTN')
    sessionEnded()
    await flushPromises()
    expect(reload).toHaveBeenCalledOnce()
    expect(dialog()).toBeNull()
  })

  it('shows what was typed first, but no password', async () => {
    type('comment', 'seen in the mother too')
    type('name', 'Cardio')
    type('password', 'secret')
    sessionEnded()
    await flushPromises()
    expect(reload).not.toHaveBeenCalled()
    expect(dialog()?.textContent).toContain('no longer signed in')
    expect(handedBack()).toBe('seen in the mother too\n\nPanel name: Cardio')

    // Requests of the page go on failing: the text stays.
    sessionEnded()
    await flushPromises()
    expect(reload).not.toHaveBeenCalled()
    expect(handedBack()).toContain('Cardio')

    dialog()!.querySelector<HTMLButtonElement>('button')!.click()
    expect(reload).toHaveBeenCalledOnce()
  })
})
