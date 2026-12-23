/** What is typed for one database is saved there, or the other one is not opened. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createPinia, setActivePinia } from 'pinia'

import InlineEditableText from '../../../src/renderer/src/components/InlineEditableText.vue'
import {
  NOT_SAVED,
  setDatabaseSwitchQuestion,
  STILL_SAVING
} from '../../../src/renderer/src/stores/database-switch'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import { createMockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'

describe('opening another database while something is typed', () => {
  enableAutoUnmount(afterEach)
  let calls: string[]
  let save: ReturnType<typeof vi.fn>
  let store: ReturnType<typeof useDatabaseStore>

  beforeEach(async () => {
    setActivePinia(createPinia())
    installCapabilities()
    calls = []
    const api = createMockApi()
    const note = <T>(name: string, answer: T) =>
      vi.fn(async () => {
        calls.push(`${name}${document.body.inert ? ' (locked)' : ''}`)
        return answer
      })
    api.database.finishWrites = note('finishWrites', true) as never
    api.database.open = note('open', {
      success: true,
      info: { path: '/b.db', name: 'b', encrypted: false }
    }) as never
    api.database.viewsReplaced = note('viewsReplaced', undefined) as never
    window.api = api as unknown as typeof window.api
    save = vi.fn(async (value: string | null) => {
      calls.push(`save ${value}`)
      await wrapper.setProps({ modelValue: value })
      return true
    })
    store = useDatabaseStore()
    const wrapper = mount(InlineEditableText, {
      attachTo: document.body,
      props: { modelValue: null, save: save as never },
      global: { plugins: [createVuetify({ components, directives })] }
    })
    await wrapper.find('.editable-text').trigger('click')
    await flushPromises()
    const field = wrapper.find('textarea')
    field.element.focus()
    await field.setValue('for alpha')
  })

  afterEach(() => {
    setDatabaseSwitchQuestion(() => null)
    document.body.inert = false
  })

  it('saves it first, and locks the page until the new views are shown', async () => {
    const before = store.revision
    const opening = store.openDatabase('/b.db')
    await opening
    expect(calls).toEqual([
      'save for alpha',
      'finishWrites (locked)',
      'open (locked)',
      'viewsReplaced (locked)'
    ])
    expect(store.revision).toBe(before + 1)
    expect(document.body.inert).toBe(false)
  })

  it('stays in the database, and gives the focus back, when the save failed', async () => {
    save.mockResolvedValue(false)
    save.mockImplementation(async () => false)
    expect(await store.openDatabase('/b.db')).toEqual({ success: false, error: NOT_SAVED })
    expect(calls).toEqual(['finishWrites (locked)'])
    expect(document.body.inert).toBe(false)
    expect((document.activeElement as HTMLTextAreaElement).value).toBe('for alpha')
  })

  it('stays when a save takes too long', async () => {
    window.api.database.finishWrites = vi.fn(async () => false)
    expect(await store.openDatabase('/b.db')).toEqual({ success: false, error: STILL_SAVING })
    expect(calls).not.toContain('open (locked)')
    expect(store.isLoading).toBe(false)
  })

  it.each([
    [{ success: false, error: 'WRONG_PASSWORD' }],
    [{ code: 'DB_ERROR', message: 'broken', userMessage: 'broken' }]
  ])('unlocks the page when the opening fails with %o', async (failure) => {
    window.api.database.open = vi.fn(async () => failure) as never
    const before = store.revision
    await store.openDatabase('/b.db').catch(() => undefined)
    expect(document.body.inert).toBe(false)
    expect(store.revision).toBe(before)
    expect(calls).not.toContain('viewsReplaced (locked)')
  })

  it('opens nothing when the user stays with an unsaved draft', async () => {
    setDatabaseSwitchQuestion(() => Promise.resolve(false))
    expect(await store.openDatabase('/b.db')).toEqual({ success: false })
    expect(calls).toEqual(['save for alpha'])
  })

  it('keeps the views when the open database was encrypted', async () => {
    const info = { path: '/a.db', name: 'a', encrypted: true }
    window.api.database.migrateToEncrypted = vi.fn(async () => ({ success: true, info })) as never
    const before = store.revision
    await store.migrateToEncrypted({ consent: true } as never)
    expect(store.isEncrypted).toBe(true)
    expect(store.revision).toBe(before)
  })
})
