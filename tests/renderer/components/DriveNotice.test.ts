import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import DriveNotice from '../../../src/renderer/src/components/DriveNotice.vue'
import { isDatabaseMenuOpen } from '../../../src/renderer/src/stores/database-switch'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import type { DatabaseDriveState } from '../../../src/shared/ipc/domains/database'
import { createMockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'

const info = { path: '/drive/a.db', name: 'a.db', encrypted: false, sessionId: 's1' }

describe('DriveNotice', () => {
  let wrapper: VueWrapper
  let tell: (state: DatabaseDriveState) => void
  const askInfo = vi.fn()

  beforeEach(async () => {
    setActivePinia(createPinia())
    installCapabilities()
    const api = createMockApi()
    askInfo.mockReset().mockResolvedValue({ ...info, drive: 'answers' })
    api.database.info = askInfo
    api.database.onDriveState = vi.fn((listener: typeof tell) => {
      tell = listener
      return () => undefined
    })
    window.api = api as unknown as typeof window.api
    await useDatabaseStore().fetchInfo()
    wrapper = mount(DriveNotice, {
      global: { plugins: [createVuetify({ components, directives })] }
    })
  })
  afterEach(() => {
    wrapper.unmount()
    isDatabaseMenuOpen.value = false
  })

  it('names the database, offers another one, and goes when the drive answers again', async () => {
    expect(wrapper.text()).toBe('')
    tell('slow')
    await flushPromises()
    expect(wrapper.text()).toContain('The drive with a.db is taking long to answer')

    tell('lost')
    await flushPromises()
    expect(wrapper.text()).toContain('The drive with a.db does not answer')
    await wrapper.get('button').trigger('click')
    expect(isDatabaseMenuOpen.value).toBe(true)
    expect(wrapper.emitted('back')).toBeUndefined()

    tell('answers')
    await flushPromises()
    expect(wrapper.text()).toBe('')
    expect(wrapper.emitted('back')).toHaveLength(1)
  })

  it('loads nothing again after a wait that ended well', async () => {
    tell('slow')
    tell('answers')
    await flushPromises()
    expect(wrapper.emitted('back')).toBeUndefined()
  })

  it('shows it to a page that is loaded while the drive is away', async () => {
    askInfo.mockResolvedValue({ ...info, drive: 'lost' })
    await useDatabaseStore().fetchInfo()
    await flushPromises()
    expect(wrapper.text()).toContain('does not answer')
  })
})
