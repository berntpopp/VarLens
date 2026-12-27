import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AppSnackbar from '../../../src/renderer/src/components/AppSnackbar.vue'
import { DATABASE_CONFIG } from '../../../src/shared/config'

describe('AppSnackbar', () => {
  let wrapper: VueWrapper<InstanceType<typeof AppSnackbar>>
  const text = (): string => document.body.querySelector('.v-snackbar')?.textContent ?? ''

  beforeEach(() => {
    vi.useFakeTimers()
    wrapper = mount(AppSnackbar, {
      global: { plugins: [createVuetify({ components, directives })] },
      attachTo: document.body
    })
  })
  afterEach(() => {
    wrapper.unmount()
    vi.useRealTimers()
  })

  // A save reported lost, and the next one of the same row saved right after it.
  it('leaves an error readable before a success message takes its place', async () => {
    wrapper.vm.show('did not answer', 'error')
    wrapper.vm.show('Classified as Benign')
    await nextTick()
    expect(text()).toContain('did not answer')
    await vi.advanceTimersByTimeAsync(2600)
    expect(text()).toContain('Classified as Benign')
  })

  it('says nothing of what failed in views that another database has replaced', async () => {
    wrapper.vm.show('Switched to b.db')
    wrapper.vm.show(`Export failed: ${DATABASE_CONFIG.MESSAGES.OTHER_SHOWN}`, 'error')
    await nextTick()
    expect(text()).toContain('Switched to b.db')
  })

  it('shows a further error at once, and a success after an error was closed', async () => {
    wrapper.vm.show('first', 'error')
    wrapper.vm.show('second', 'error')
    await nextTick()
    expect(text()).toContain('second')
    const close = [...document.body.querySelectorAll('button')].find((b) =>
      /Close/.test(b.textContent ?? '')
    )
    close?.click()
    wrapper.vm.show('saved')
    await nextTick()
    expect(text()).toContain('saved')
  })
})
