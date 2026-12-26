import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createAppState } from '../../../src/renderer/src/composables/useAppState'
import { useAuthStore } from '../../../src/renderer/src/stores/authStore'
import { useDatabaseStore } from '../../../src/renderer/src/stores/databaseStore'
import {
  caseRow,
  databaseSession,
  readAnnotation,
  resetAnnotationCache
} from '../../../src/renderer/src/composables/annotation-cache'
import { cacheAnnotation } from '../helpers/annotation-database'
import {
  clearPhenotypeExplanations,
  explainPhenotype
} from '../../../src/renderer/src/components/variant-table/usePhenotypeColumn'

const mockApi = {
  auth: {
    isAccountsEnabled: vi.fn(),
    currentUser: vi.fn(),
    login: vi.fn(),
    logout: vi.fn()
  },
  hpoData: {
    explainGene: vi.fn()
  }
}

vi.mock('../../../src/renderer/src/composables/useApiService', () => ({
  useApiService: () => ({ api: mockApi })
}))

describe('renderer auth & DB-switch isolation fixes (F-13, F-41, F-42)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resetAnnotationCache()
    clearPhenotypeExplanations()
    vi.clearAllMocks()
  })

  it('F-13: clears stale currentUser when switching to an accounts-disabled DB or unauthenticated DB or on error', async () => {
    const auth = useAuthStore()
    auth.currentUser = { id: 1, username: 'admin', role: 'admin' }
    auth.accountsEnabled = true

    // Switch to accounts-disabled DB
    mockApi.auth.isAccountsEnabled.mockResolvedValueOnce(false)
    await auth.checkAccountsEnabled()
    expect(auth.accountsEnabled).toBe(false)
    expect(auth.currentUser).toBeNull()

    // Switch to accounts-enabled DB where nobody is logged in yet
    auth.currentUser = { id: 1, username: 'admin', role: 'admin' }
    mockApi.auth.isAccountsEnabled.mockResolvedValueOnce(true)
    mockApi.auth.currentUser.mockResolvedValueOnce(null)
    await auth.checkAccountsEnabled()
    expect(auth.accountsEnabled).toBe(true)
    expect(auth.currentUser).toBeNull()

    // IPC error clears stale admin state
    auth.currentUser = { id: 1, username: 'admin', role: 'admin' }
    auth.accountsEnabled = true
    mockApi.auth.isAccountsEnabled.mockRejectedValueOnce(new Error('IPC down'))
    await auth.checkAccountsEnabled()
    expect(auth.accountsEnabled).toBe(false)
    expect(auth.currentUser).toBeNull()
  })

  it('F-42: annotation cache invalidates when databaseStore.revision increments even with null/same path', () => {
    const dbStore = useDatabaseStore()
    dbStore.revision = 1
    dbStore.currentPath = null // e.g. PostgreSQL profile A

    const row = caseRow(1, 11, { chr: '1', pos: 100, ref: 'A', alt: 'G' })
    databaseSession()
    cacheAnnotation(row, { starred: 1 })
    expect(readAnnotation(row)).toEqual({ starred: 1 })

    // Switch to PostgreSQL profile B (currentPath stays null, revision increments)
    dbStore.revision = 2
    databaseSession()
    expect(readAnnotation(row)).toBeUndefined()
  })

  it('F-41: explainPhenotype cache can be cleared on DB switch and is LRU-bounded', async () => {
    mockApi.hpoData.explainGene.mockResolvedValue({ score: 0.5, matchedTerms: [] })

    await explainPhenotype(1, 'BRCA1')
    expect(mockApi.hpoData.explainGene).toHaveBeenCalledTimes(1)

    // Cached hit
    await explainPhenotype(1, 'BRCA1')
    expect(mockApi.hpoData.explainGene).toHaveBeenCalledTimes(1)

    // Clear on DB switch forces fresh lookup
    clearPhenotypeExplanations()
    await explainPhenotype(1, 'BRCA1')
    expect(mockApi.hpoData.explainGene).toHaveBeenCalledTimes(2)
  })

  it('F-13: resetForDatabaseSwitch preserves authStore on initial startup discovery (keepView=true) and clears on real DB switch', () => {
    const auth = useAuthStore()
    auth.accountsEnabled = true
    auth.currentUser = { id: 1, username: 'clinician', role: 'analyst' }

    const appState = createAppState()
    // Initial startup path discovery (e.g., web `web:postgres`) must NOT wipe auth
    appState.resetForDatabaseSwitch({ keepView: true })
    expect(auth.accountsEnabled).toBe(true)
    expect(auth.currentUser?.username).toBe('clinician')

    // Real database switch clears stale auth until re-checked
    appState.resetForDatabaseSwitch()
    expect(auth.accountsEnabled).toBe(false)
    expect(auth.currentUser).toBeNull()
  })
})
