import { beforeEach, describe, expect, it } from 'vitest'
import { VIEW_STATE_MEMORY } from '../../../../src/renderer/src/config/viewStateMemory'
import {
  clearViewState,
  loadViewState,
  saveViewState
} from '../../../../src/renderer/src/utils/url-state/view-state-memory'

describe('clearing the remembered views (desktop sign-in, #295)', () => {
  beforeEach(() => localStorage.clear())

  it('forgets every remembered view and nothing else', () => {
    localStorage.setItem('varlens.theme', 'dark')
    saveViewState('/a.db|case:1', { q: 'BRCA1' })
    saveViewState('/a.db|case:2', { q: 'TP53' })
    expect(loadViewState('/a.db|case:1')).toEqual({ q: 'BRCA1' })

    clearViewState()

    expect(localStorage.getItem(VIEW_STATE_MEMORY.storageKey)).toBeNull()
    expect(loadViewState('/a.db|case:1')).toBeNull()
    expect(loadViewState('/a.db|case:2')).toBeNull()
    expect(localStorage.getItem('varlens.theme')).toBe('dark')
  })
})
