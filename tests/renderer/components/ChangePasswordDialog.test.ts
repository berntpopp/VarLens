import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import ChangePasswordDialog from '../../../src/renderer/src/components/ChangePasswordDialog.vue'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'

const vuetify = createVuetify({ components, directives })
let wrapper: VueWrapper<InstanceType<typeof ChangePasswordDialog>>

const button = (text: string): VueWrapper =>
  wrapper.findAllComponents({ name: 'VBtn' }).find((b) => b.text() === text)!

async function submit(change: () => Promise<{ success: boolean }>): Promise<void> {
  vi.spyOn(useDatabaseStore(), 'changePassword').mockImplementation(change)
  wrapper = mount(ChangePasswordDialog, { global: { plugins: [vuetify] }, attachTo: document.body })
  wrapper.vm.show()
  await nextTick()
  for (const field of wrapper.findAllComponents({ name: 'VTextField' })) {
    await field.setValue('new password')
  }
  await button('Change Password').trigger('click')
  await flushPromises()
}

describe('ChangePasswordDialog', () => {
  beforeEach(() => setActivePinia(createPinia()))
  afterEach(() => wrapper.unmount())

  it('shows why the password was not changed', async () => {
    await submit(async () => {
      throw new Error('The old one still works.')
    })
    const confirm = wrapper.findAllComponents({ name: 'VTextField' })[1]
    expect(confirm.props('errorMessages')).toBe('The old one still works.')
    expect(button('Cancel').props('disabled')).toBe(false)
  })

  it('cannot be dismissed while the change is running', async () => {
    let finish: (result: { success: boolean }) => void = () => undefined
    await submit(() => new Promise((resolve) => (finish = resolve)))
    expect(button('Cancel').props('disabled')).toBe(true)
    expect(wrapper.findComponent({ name: 'VDialog' }).props('persistent')).toBe(true)

    finish({ success: true })
    await flushPromises()
    expect(wrapper.emitted('password-changed')).toHaveLength(1)
  })
})
