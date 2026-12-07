import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import DatabasePicker from '../../../src/renderer/src/components/DatabasePicker.vue'
import { setDatabaseSwitchQuestion } from '../../../src/renderer/src/stores/database-switch'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import { useDesktopAuthStore } from '../../../src/renderer/src/stores/desktopAuthStore'
import type { PostgresConnectionProfilePublic } from '../../../src/shared/types/postgres-profile'
import { DATABASE_CONFIG } from '../../../src/shared/config'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { installCapabilities } from '../helpers/capabilities'

const vuetify = createVuetify({ components, directives })

const POSTGRES_PROFILE: PostgresConnectionProfilePublic = {
  id: 'profile-1',
  name: 'Lab PostgreSQL',
  host: 'localhost',
  port: 5432,
  database: 'varlens',
  username: 'varlens',
  schema: 'public',
  sslMode: 'disable',
  poolMax: 5,
  connectionTimeoutMillis: 5000,
  statementTimeoutMs: 30000,
  lockTimeoutMs: 5000,
  idleInTransactionSessionTimeoutMs: 60000,
  caCertificateConfigured: false
}

describe('DatabasePicker', () => {
  let wrapper: VueWrapper<InstanceType<typeof DatabasePicker>>
  let mockApi: MockApi

  beforeEach(() => {
    setActivePinia(createPinia())
    installCapabilities()
    mockApi = createMockApi()
    mockApi.database.deleteFile = vi.fn().mockResolvedValue({ success: true })
    window.api = mockApi as unknown as typeof window.api
    window.__VARLENS_WEB__ = false
  })

  afterEach(() => {
    wrapper?.unmount()
    document.body.innerHTML = ''
    window.__VARLENS_WEB__ = false
    vi.restoreAllMocks()
  })

  function mountPicker() {
    wrapper = mount(DatabasePicker, {
      global: { plugins: [vuetify] },
      attachTo: document.body
    })
    return wrapper
  }

  async function openPickerMenu() {
    await wrapper.find('button').trigger('click')
    await wrapper.vm.$nextTick()
    await flushPromises()
  }

  function clickAction(label: string) {
    const button = document.body.querySelector(`button[aria-label="${label}"]`)
    expect(button).toBeInstanceOf(HTMLButtonElement)
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  it('renders PostgreSQL workspaces separately from recent SQLite databases', async () => {
    const store = useDatabaseStore()
    store.recentDatabases = [{ path: '/tmp/case.sqlite', name: 'case.sqlite', lastOpened: 1 }]
    store.postgresProfiles = [POSTGRES_PROFILE]
    mockApi.database.postgresProfilesList.mockResolvedValue([POSTGRES_PROFILE])

    mountPicker()
    await openPickerMenu()

    const menuText = document.body.textContent ?? ''
    expect(menuText).toContain('Recent Databases')
    expect(menuText).toContain('case.sqlite')
    expect(menuText).toContain('PostgreSQL Workspaces')
    expect(menuText).toContain('Lab PostgreSQL')
    expect(menuText).toContain('localhost:5432/varlens')
  })

  it('opens the PostgreSQL connection dialog from the add action', async () => {
    mountPicker()
    await openPickerMenu()

    clickAction('Add PostgreSQL workspace')
    await flushPromises()

    expect(document.body.textContent).toContain('PostgreSQL Workspace')
    expect(document.body.textContent).toContain('Display Name')
  })

  it('connects to a saved PostgreSQL profile and emits database-switched', async () => {
    const store = useDatabaseStore()
    store.postgresProfiles = [POSTGRES_PROFILE]
    mockApi.database.postgresProfilesList.mockResolvedValue([POSTGRES_PROFILE])
    mockApi.database.postgresProfileOpen.mockResolvedValue({
      success: true,
      info: {
        path: 'postgres://profile-1',
        name: 'Lab PostgreSQL',
        encrypted: false
      }
    })

    mountPicker()
    await openPickerMenu()
    clickAction('Connect PostgreSQL workspace Lab PostgreSQL')
    await flushPromises()

    expect(mockApi.database.postgresProfileOpen).toHaveBeenCalledWith('profile-1')
    expect(wrapper.emitted('database-switched')).toEqual([[]])
  })

  it('reports no error when the user does not wait for a server', async () => {
    useDatabaseStore().postgresProfiles = [POSTGRES_PROFILE]
    mockApi.database.postgresProfilesList.mockResolvedValue([POSTGRES_PROFILE])
    mockApi.database.postgresProfileOpen.mockReturnValue(new Promise(() => {}))

    mountPicker()
    await openPickerMenu()
    clickAction('Connect PostgreSQL workspace Lab PostgreSQL')
    const cancel = '[data-testid="database-switch-stay"]'
    await vi.waitFor(() => expect(document.querySelector(cancel)).not.toBeNull(), 3000)
    expect(document.querySelector('dialog')!.textContent).toContain('Opening Lab PostgreSQL')
    document.querySelector<HTMLElement>(cancel)!.click()
    await vi.waitFor(() => expect(useDatabaseStore().isLoading).toBe(false))

    expect(mockApi.database.cancelSwitch).toHaveBeenCalledOnce()
    expect(wrapper.emitted('error')).toBeUndefined()
    expect(wrapper.emitted('database-switched')).toBeUndefined()
  })

  it('emits errors when PostgreSQL profile open fails', async () => {
    const store = useDatabaseStore()
    store.postgresProfiles = [POSTGRES_PROFILE]
    mockApi.database.postgresProfilesList.mockResolvedValue([POSTGRES_PROFILE])
    mockApi.database.postgresProfileOpen.mockRejectedValue(new Error('connection failed'))

    mountPicker()
    await openPickerMenu()
    clickAction('Connect PostgreSQL workspace Lab PostgreSQL')
    await flushPromises()

    expect(wrapper.emitted('database-switched')).toBeUndefined()
    expect(wrapper.emitted('error')).toEqual([['connection failed']])
  })

  it('removes a PostgreSQL profile without deleting any SQLite file', async () => {
    const store = useDatabaseStore()
    store.postgresProfiles = [POSTGRES_PROFILE]
    mockApi.database.postgresProfilesList.mockResolvedValue([POSTGRES_PROFILE])

    mountPicker()
    await openPickerMenu()
    clickAction('Remove PostgreSQL workspace Lab PostgreSQL')
    await flushPromises()

    expect(mockApi.database.postgresProfileRemove).toHaveBeenCalledWith('profile-1')
    expect(mockApi.database.deleteFile).not.toHaveBeenCalled()
  })

  describe('deleting a file', () => {
    const dialog = (): HTMLElement =>
      document.querySelector('[data-testid="delete-database-dialog"]')!
    const isShown = (): boolean =>
      dialog()?.closest<HTMLElement>('.v-overlay__content')?.style.display === ''
    const buttons = (): string[] =>
      [...dialog().querySelectorAll('button')].map((button) => button.textContent!.trim())
    const click = async (label: string): Promise<void> => {
      const all = [...dialog().querySelectorAll('button')]
      all.find((button) => button.textContent!.trim() === label)!.click()
      await flushPromises()
    }

    beforeEach(async () => {
      useDatabaseStore().recentDatabases = [{ path: '/tmp/a.db', name: 'a.db', lastOpened: 1 }]
      mountPicker()
      await openPickerMenu()
      clickAction('Delete file from disk')
      await flushPromises()
    })

    it('shows that it runs, and cannot be left until it is over', async () => {
      let finish!: (answer: unknown) => void
      const deleteFile = vi.fn(() => new Promise((done) => (finish = done)))
      mockApi.database.deleteFile = deleteFile
      expect(buttons()).toEqual(['Cancel', 'Delete'])
      await click('Delete')

      expect(deleteFile).toHaveBeenCalledWith('/tmp/a.db')
      expect(dialog().textContent).toContain('Deleting a.db')
      expect(dialog().querySelector('[role="progressbar"]')).not.toBeNull()
      expect(buttons()).toEqual([])
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      document.querySelector<HTMLElement>('.v-dialog .v-overlay__scrim')!.click()
      await flushPromises()
      expect(isShown()).toBe(true)

      finish({ success: true })
      await vi.waitFor(() => expect(isShown()).toBe(false))
      expect(mockApi.database.recentList).toHaveBeenCalled()
    })

    it('stays open with the reason when the file was not deleted', async () => {
      const refusal = { code: 'CONFLICT', message: 'x', userMessage: '"a.db" is open.' }
      mockApi.database.deleteFile = vi.fn().mockResolvedValue(refusal)
      await click('Delete')

      expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('"a.db" is open.')
      expect(isShown()).toBe(true)
      expect(buttons()).toEqual(['Close', 'Try again'])

      mockApi.database.deleteFile = vi.fn().mockResolvedValue({ success: true })
      await click('Try again')
      await vi.waitFor(() => expect(isShown()).toBe(false))
    })
  })

  it('asks for the password when "Open..." picks an encrypted database', async () => {
    mockApi.database.selectFile = vi.fn().mockResolvedValue('/x.db')
    mockApi.database.open = vi.fn().mockResolvedValue({ success: false, needsPassword: true })

    mountPicker()
    await openPickerMenu()
    const open = [...document.body.querySelectorAll('.v-list-item')].find(
      (el) => el.textContent?.trim() === 'Open...'
    ) as HTMLElement
    open.click()
    await flushPromises()

    expect(mockApi.database.open).toHaveBeenCalledWith('/x.db', undefined)
    expect(document.body.textContent).toContain('Enter Database Password')
  })

  it.each([
    ['opened', { success: true, info: { path: '/x.db', name: 'x', encrypted: false } }],
    ['refused', { success: false, error: 'damaged' }]
  ])('has the focus again when a database from its menu was %s', async (_how, answer) => {
    mockApi.database.open = vi.fn().mockResolvedValue(answer)
    mockApi.database.recentList = vi.fn().mockResolvedValue([{ path: '/x.db', name: 'x' }])
    await useDatabaseStore().fetchRecent()
    mountPicker()
    await openPickerMenu()
    const recent = [...document.body.querySelectorAll('.v-list-item')].find((el) =>
      el.textContent?.includes('/x.db')
    ) as HTMLElement
    ;(document.activeElement as HTMLElement | null)?.blur()
    recent.click()
    await flushPromises()
    await flushPromises()

    expect(mockApi.database.open).toHaveBeenCalled()
    expect(document.activeElement).toBe(wrapper.find('[data-testid="database-picker"]').element)
  })

  it('asks about unsaved work before a dialog would cover the question', async () => {
    let answer!: (goOn: boolean) => void
    setDatabaseSwitchQuestion(() => new Promise((resolve) => (answer = resolve)))
    mountPicker()
    const dialogs = (): number => document.body.querySelectorAll('.v-dialog .v-card').length
    await openPickerMenu()
    for (const goOn of [false, true]) {
      const create = [...document.body.querySelectorAll('.v-list-item')].find((el) =>
        el.textContent?.includes('New...')
      ) as HTMLElement
      create.click()
      await flushPromises()
      expect(dialogs()).toBe(0)
      answer(goOn)
      await flushPromises()
      expect(dialogs()).toBe(goOn ? 1 : 0)
    }
    setDatabaseSwitchQuestion(() => null)
  })

  it('reports a failing file dialog and opens nothing', async () => {
    mockApi.database.selectFile = vi.fn().mockResolvedValue({
      code: 'UNKNOWN',
      message: 'portal is gone',
      userMessage: 'The file dialog could not be shown'
    })
    mockApi.database.open = vi.fn()

    mountPicker()
    await openPickerMenu()
    const open = [...document.body.querySelectorAll('.v-list-item')].find(
      (el) => el.textContent?.trim() === 'Open...'
    ) as HTMLElement
    open.click()
    await flushPromises()

    expect(wrapper.emitted('error')).toEqual([['The file dialog could not be shown']])
    expect(mockApi.database.open).not.toHaveBeenCalled()
  })

  it('reports a refused open (damaged file) instead of failing silently', async () => {
    mockApi.database.selectFile = vi.fn().mockResolvedValue('/x.xlsx')
    mockApi.database.open = vi.fn().mockResolvedValue({
      code: 'INVALID_PARAMETERS',
      message: 'Not an encrypted database',
      userMessage: DATABASE_CONFIG.MESSAGES.NOT_A_DATABASE
    })

    mountPicker()
    await openPickerMenu()
    const open = [...document.body.querySelectorAll('.v-list-item')].find(
      (el) => el.textContent?.trim() === 'Open...'
    ) as HTMLElement
    open.click()
    await flushPromises()

    expect(wrapper.emitted('error')).toEqual([[DATABASE_CONFIG.MESSAGES.NOT_A_DATABASE]])
  })

  it('disables open, switch and connect actions while a database is loading (#561)', async () => {
    const store = useDatabaseStore()
    store.recentDatabases = [{ path: '/tmp/case.sqlite', name: 'case.sqlite', lastOpened: 1 }]
    store.postgresProfiles = [POSTGRES_PROFILE]
    mockApi.database.postgresProfilesList.mockResolvedValue([POSTGRES_PROFILE])
    store.isLoading = true

    mountPicker()
    await openPickerMenu()

    const items = [...document.body.querySelectorAll('.v-list-item')]
    for (const label of ['case.sqlite', 'Open...', 'New...']) {
      const item = items.find((el) => el.textContent?.includes(label)) as HTMLElement
      expect(item.classList.contains('v-list-item--disabled')).toBe(true)
    }
    const connect = document.body.querySelector(
      'button[aria-label="Connect PostgreSQL workspace Lab PostgreSQL"]'
    ) as HTMLButtonElement
    expect(connect.disabled).toBe(true)
  })

  it('hides desktop database actions in web mode', async () => {
    window.__VARLENS_WEB__ = true
    installCapabilities({ runtime: 'web', role: 'user', storage: null })
    const store = useDatabaseStore()
    store.currentName = 'VarLens Web'
    store.currentPath = 'web:postgres'
    store.recentDatabases = [{ path: '/tmp/case.sqlite', name: 'case.sqlite', lastOpened: 1 }]
    store.postgresProfiles = [POSTGRES_PROFILE]

    mountPicker()
    await openPickerMenu()

    const menuText = document.body.textContent ?? ''
    expect(menuText).toContain('VarLens Web')
    expect(menuText).toContain('web:postgres')
    expect(menuText).not.toContain('Recent Databases')
    expect(menuText).not.toContain('Open...')
    expect(menuText).not.toContain('New...')
    expect(menuText).not.toContain('Add PostgreSQL...')
    expect(mockApi.database.postgresProfilesList).not.toHaveBeenCalled()
  })

  it('hides server workspaces and file deletion under desktop platform sign-in', async () => {
    useDesktopAuthStore().status = {
      mode: 'platform',
      state: 'signed-in',
      issuer: 'https://idp.example.org/realms/varlens'
    }
    const store = useDatabaseStore()
    store.currentPath = '/tmp/open.sqlite'
    store.recentDatabases = [{ path: '/tmp/case.sqlite', name: 'case.sqlite', lastOpened: 1 }]
    store.postgresProfiles = [POSTGRES_PROFILE]

    mountPicker()
    await openPickerMenu()

    const menuText = document.body.textContent ?? ''
    expect(menuText).toContain('case.sqlite')
    expect(menuText).toContain('Open...')
    expect(menuText).not.toContain('PostgreSQL Workspaces')
    expect(menuText).not.toContain('Lab PostgreSQL')
    expect(menuText).not.toContain('Add PostgreSQL...')
    expect(document.body.querySelector('button[aria-label="Delete file from disk"]')).toBeNull()
    expect(document.body.querySelector('button[aria-label="Remove from list"]')).not.toBeNull()
    expect(mockApi.database.postgresProfilesList).not.toHaveBeenCalled()
  })

  describe('BLOCKER 1: Change Password vs Set Recovery Passphrase gating', () => {
    it('hides "Change Password..." for a key-store-managed encrypted database, showing only "Set Recovery Passphrase..."', async () => {
      const store = useDatabaseStore()
      store.currentPath = '/tmp/managed.db'
      store.currentName = 'managed.db'
      store.isEncrypted = true
      store.keyManaged = true

      mountPicker()
      await openPickerMenu()

      const menuText = document.body.textContent ?? ''
      expect(menuText).toContain('Set Recovery Passphrase...')
      expect(menuText).not.toContain('Change Password...')
    })

    it('shows "Change Password..." for a legacy explicit-password encrypted database with no managed key', async () => {
      const store = useDatabaseStore()
      store.currentPath = '/tmp/legacy.db'
      store.currentName = 'legacy.db'
      store.isEncrypted = true
      store.keyManaged = false

      mountPicker()
      await openPickerMenu()

      const menuText = document.body.textContent ?? ''
      expect(menuText).not.toContain('Set Recovery Passphrase...')
      expect(menuText).toContain('Change Password...')
    })
  })
})
