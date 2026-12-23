import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import DatabaseSwitchDialog from '../../../src/renderer/src/components/DatabaseSwitchDialog.vue'
import { switchStep } from '../../../src/renderer/src/stores/database-switch'

describe('DatabaseSwitchDialog', () => {
  enableAutoUnmount(afterEach)
  let wrapper: VueWrapper
  const stay = vi.fn()
  const goOn = vi.fn()

  const dialog = () => wrapper.find<HTMLDialogElement>('dialog')
  async function after(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms)
    await nextTick()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    stay.mockReset()
    goOn.mockReset()
    wrapper = mount(DatabaseSwitchDialog, {
      attachTo: document.body,
      global: { plugins: [createVuetify({ components, directives })] }
    })
  })

  afterEach(() => {
    switchStep.value = null
    vi.useRealTimers()
  })

  it('says what is waited for after a second, and lets the user stay', async () => {
    switchStep.value = { kind: 'saving', database: 'b.db', stay }
    await after(600)
    switchStep.value = { kind: 'opening', database: 'b.db', stay }
    expect(dialog().exists()).toBe(false)
    await after(600)
    expect(dialog().element.open).toBe(true)
    expect(dialog().text()).toContain('Opening b.db')
    expect(dialog().text()).toContain('the current database stays open')
    await wrapper.find('[data-testid="database-switch-stay"]').trigger('click')
    expect(stay).toHaveBeenCalledOnce()
    switchStep.value = null
    await after(0)
    expect(dialog().exists()).toBe(false)
  })

  it('shows nothing for a switch that takes less', async () => {
    switchStep.value = { kind: 'opening', database: 'b.db', stay }
    await after(900)
    switchStep.value = null
    await after(900)
    expect(dialog().exists()).toBe(false)
  })

  it('asks at once about what would be lost; Escape stays', async () => {
    const unsaved = ['Global comment on 1:5 A>T', 'Age, case alpha']
    switchStep.value = { kind: 'losing', database: 'b.db', unsaved, stay, goOn }
    await after(0)
    expect(dialog().element.open).toBe(true)
    expect(wrapper.findAll('li').map((item) => item.text())).toEqual(unsaved)
    await dialog().trigger('cancel')
    expect(stay).toHaveBeenCalledOnce()
    expect(goOn).not.toHaveBeenCalled()
    await wrapper.find('[data-testid="database-switch-go-on"]').trigger('click')
    expect(goOn).toHaveBeenCalledOnce()
  })
})
