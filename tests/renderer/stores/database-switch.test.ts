/**
 * What is typed for one database is saved there or given up knowingly, and in the end
 * the page shows the database that main has open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { createPinia, setActivePinia, storeToRefs } from 'pinia'
import { defineComponent, h, onBeforeUnmount, ref } from 'vue'

import InlineEditableText from '../../../src/renderer/src/components/InlineEditableText.vue'
import { AppStateKey } from '../../../src/renderer/src/composables/useAppState'
import {
  NOT_OPENED,
  saveBeforeQuit,
  setDatabaseSwitchQuestion,
  switchStep,
  UNCONFIRMED,
  type SwitchStep
} from '../../../src/renderer/src/stores/database-switch'
import { trackSave } from '../../../src/renderer/src/stores/saves-under-way'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import { createMockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'

const A = { sessionId: 'session-a', path: '/a.db', name: 'a', encrypted: false }
const B = { sessionId: 'session-b', path: '/b.db', name: 'b', encrypted: false }

/** The step that the dialog shows; fails when the switch is not at it. */
async function stepOf<K extends SwitchStep['kind']>(
  kind: K
): Promise<Extract<SwitchStep, { kind: K }>> {
  await vi.waitFor(() => expect(switchStep.value?.kind).toBe(kind))
  return switchStep.value as Extract<SwitchStep, { kind: K }>
}

describe('opening another database while something is typed', () => {
  enableAutoUnmount(afterEach)
  let calls: string[]
  let openInMain: typeof A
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
    openInMain = A
    api.database.info = vi.fn(async () => openInMain) as never
    api.database.open = vi.fn(async () => {
      calls.push(`open${document.body.inert ? ' (locked)' : ''}`)
      openInMain = B
      return { success: true, info: B }
    }) as never
    api.database.viewsReplaced = vi.fn(async (id: string, isSameData: boolean) => {
      const views = isSameData ? ', the views stay' : store.isReplacingViews ? '' : ' TOO LATE'
      calls.push(`${id} is shown${document.body.inert ? ' (locked)' : ''}${views}`)
    }) as never
    window.api = api as unknown as typeof window.api
    store = useDatabaseStore()
    save = vi.fn(async (value: string | null) => {
      calls.push(`save ${value}`)
      await wrapper.setProps({ modelValue: value })
      return true
    })
    await store.fetchInfo()
    calls = []
    const wrapper = mount(InlineEditableText, {
      attachTo: document.body,
      props: {
        modelValue: null,
        label: 'Case comment on 1:5 A>T',
        perCase: true,
        save: save as never
      },
      global: {
        plugins: [createVuetify({ components, directives })],
        provide: { [AppStateKey as symbol]: { selectedCaseName: ref('alpha') } }
      }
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
      'session-b is shown (locked)'
    ])
    expect(store.revision).toBe(before + 1)
    expect(document.body.inert).toBe(false)
  })

  describe('when the save failed', () => {
    beforeEach(() => save.mockImplementation(async () => false))

    it('says what would be lost, and gives the focus back to a user who stays', async () => {
      const opening = store.openDatabase('/data/b.db')
      const { database, unsaved, stay } = await stepOf('losing')
      expect(database).toBe('b.db')
      expect(unsaved).toEqual(['Case comment on 1:5 A>T, case alpha'])
      stay()
      expect(await opening).toEqual({ success: false, error: NOT_OPENED })
      expect(calls).toEqual(['finishWrites (locked)'])
      expect(switchStep.value).toBeNull()
      expect(document.body.inert).toBe(false)
      expect((document.activeElement as HTMLTextAreaElement).value).toBe('for alpha')
    })

    it('opens the other one when the user gives it up', async () => {
      const opening = store.openDatabase('/b.db')
      ;(await stepOf('losing')).goOn()
      expect(await opening).toMatchObject({ success: true })
      expect(store.currentPath).toBe('/b.db')
    })
  })

  describe('when a save is never answered', () => {
    it.each([
      ['the field that is still open', () => new Promise(() => {}), 'Case comment on 1:5 A>T'],
      ['the last change', async () => true, UNCONFIRMED]
    ])('names %s, and lets the user go on', async (_what, saving, expected) => {
      save.mockImplementation(saving as never)
      window.api.database.finishWrites = vi.fn(async () => {
        await flushPromises()
        return false
      })
      const opening = store.openDatabase('/b.db')
      const { unsaved, goOn } = await stepOf('losing')
      expect(unsaved).toEqual([expect.stringContaining(expected)])
      goOn()
      expect(await opening).toMatchObject({ success: true })
      expect(store.isLoading).toBe(false)
    })

    it('need not be waited for', async () => {
      window.api.database.finishWrites = vi.fn(() => new Promise(() => {})) as never
      const opening = store.openDatabase('/b.db')
      ;(await stepOf('saving')).stay()
      expect(await opening).toEqual({ success: false, error: NOT_OPENED })
      expect(calls).not.toContain('open (locked)')
    })
  })

  describe.each([
    ['an answer', { success: false, error: 'WRONG_PASSWORD' }],
    ['an error', { code: 'DB_ERROR', message: 'broken', userMessage: 'broken' }]
  ])('when the opening fails with %s', (_how, failure) => {
    it('unlocks the page and keeps what it shows', async () => {
      window.api.database.open = vi.fn(async () => failure) as never
      const before = store.revision
      await store.openDatabase('/b.db').catch(() => undefined)
      expect(document.body.inert).toBe(false)
      expect(store.revision).toBe(before)
      expect(calls).not.toContain('session-b is shown (locked)')
    })

    it('shows the other database if main has switched to it all the same', async () => {
      window.api.database.open = vi.fn(async () => {
        openInMain = B
        return failure
      }) as never
      const before = store.revision
      await store.openDatabase('/b.db').catch(() => undefined)
      expect(store.currentPath).toBe('/b.db')
      expect(store.revision).toBe(before + 1)
      expect(calls.at(-1)).toBe('session-b is shown (locked)')
      expect(document.body.inert).toBe(false)
    })
  })

  describe('before the app ends', () => {
    it('saves it, and is not done before every save was answered', async () => {
      const answers = [false, true]
      window.api.database.finishWrites = vi.fn(async () => {
        calls.push('finishWrites')
        return answers.shift() ?? true
      }) as never
      await saveBeforeQuit(window.api)
      expect(calls).toEqual(['save for alpha', 'finishWrites', 'finishWrites'])
    })

    it('is not done while a save still reads what is stored, which looks like a view', async () => {
      let answer!: () => void
      void trackSave(new Promise<void>((done) => (answer = done)))
      const isDone = vi.fn()
      const saving = saveBeforeQuit(window.api).then(isDone)
      await vi.waitFor(() =>
        expect(calls.filter((call) => call === 'finishWrites').length).toBeGreaterThan(2)
      )
      expect(isDone).not.toHaveBeenCalled()
      answer()
      await saving
    })

    it('is not done while something was refused, but as soon as that is saved', async () => {
      save.mockImplementationOnce(async () => false)
      const isDone = vi.fn()
      const saving = saveBeforeQuit(window.api).then(isDone)
      await vi.waitFor(() => expect(calls.length).toBeGreaterThan(1))
      expect(isDone).not.toHaveBeenCalled()

      const field = document.querySelector('textarea')
      field?.focus()
      field?.blur()
      await saving
      expect(calls).toContain('save for alpha')
    })
  })

  it('takes the old views off the page before main and page change, then shows the new', async () => {
    const seen: string[] = []
    const Views = defineComponent({
      setup() {
        const { databaseKey, isReopening } = storeToRefs(store)
        const View = defineComponent({
          props: { name: { type: String, required: true } },
          setup(props) {
            seen.push(`${props.name} comes after ${calls.at(-1)}`)
            onBeforeUnmount(() => seen.push(`${props.name} goes after ${calls.at(-1)}`))
            return () => null
          }
        })
        return () =>
          isReopening.value ? null : h(View, { key: databaseKey.value, name: store.currentName })
      }
    })
    mount(Views)
    seen.length = 0
    await store.openDatabase('/b.db')
    expect(seen).toEqual([
      'a goes after open (locked)',
      'b comes after session-b is shown (locked)'
    ])
  })

  it('gives the page back when main does not say either which one is open', async () => {
    window.api.database.open = vi.fn().mockRejectedValue(new Error('broken'))
    window.api.database.info = vi.fn().mockRejectedValue(new Error('broken'))
    await expect(store.openDatabase('/b.db')).rejects.toThrow('broken')
    expect(document.body.inert).toBe(false)
  })

  describe('when the opening takes long', () => {
    let finish: (result: unknown) => void

    beforeEach(() => {
      window.api.database.open = vi.fn(() => new Promise((resolve) => (finish = resolve))) as never
    })

    it('goes on in the old one when the user does not wait, whatever comes later', async () => {
      const before = store.revision
      const opening = store.openDatabase('/b.db')
      ;(await stepOf('opening')).stay()
      expect(await opening).toEqual({ success: false, error: NOT_OPENED })
      expect(window.api.database.cancelSwitch).toHaveBeenCalledOnce()
      expect(document.body.inert).toBe(false)
      finish({ success: true, info: B })
      await flushPromises()
      expect(store.currentPath).toBe('/a.db')
      expect(store.revision).toBe(before)
    })

    it('shows the new one when it was opened just before the user gave up', async () => {
      const opening = store.openDatabase('/b.db')
      const { stay } = await stepOf('opening')
      openInMain = B
      stay()
      expect(await opening).toEqual({ success: true })
      expect(store.currentPath).toBe('/b.db')
    })
  })

  it('shows a warning of a database that is open all the same', async () => {
    const result = { success: true, warning: 'Its key could not be stored.', info: B }
    window.api.database.open = vi.fn(async () => result) as never
    await store.openDatabase('/b.db')
    expect(store.openWarning).toBe('Its key could not be stored.')
  })

  it('opens nothing when the user stays with an unsaved draft', async () => {
    setDatabaseSwitchQuestion(() => Promise.resolve(false))
    expect(await store.openDatabase('/b.db')).toEqual({ success: false })
    expect(calls).toEqual(['save for alpha'])
  })

  it('keeps the views when the open database was encrypted', async () => {
    const info = { ...A, sessionId: 'session-a2', encrypted: true }
    window.api.database.migrateToEncrypted = vi.fn(async () => ({ success: true, info })) as never
    const before = store.revision
    await store.migrateToEncrypted({ consent: true } as never)
    expect(store.isEncrypted).toBe(true)
    expect(store.revision).toBe(before)
    expect(calls).toEqual(['session-a2 is shown, the views stay'])
  })

  it('keeps the views when the encryption failed and the database was opened again', async () => {
    window.api.database.migrateToEncrypted = vi.fn(async () => {
      openInMain = { ...A, sessionId: 'session-a2' }
      return { code: 'DB_ERROR', message: 'disk full', userMessage: 'disk full' }
    }) as never
    const before = store.revision
    await expect(store.migrateToEncrypted({ consent: true } as never)).rejects.toThrow()
    expect(store.revision).toBe(before)
    expect(calls).toEqual(['session-a2 is shown, the views stay'])
  })
})
