/**
 * Tests for CaseMetadataCard's `handleCreateCohort` error surfacing.
 *
 * `createAndAssignCohort` (useCaseMetadata.ts) has no internal try/catch —
 * unlike its optimistic-update siblings (updateStatus/setCaseCohorts/etc.)
 * it throws when `api.caseMetadata.createCohort` resolves a
 * `SerializableError` (e.g. a UNIQUE-constraint violation on a duplicate
 * cohort name). Before this fix, `handleCreateCohort` awaited it with no
 * try/catch, so a duplicate name produced an unhandled promise rejection
 * instead of a user-visible error. The fix surfaces the failure via the
 * app's existing global snackbar (`useAppState().showSnack`, the same
 * mechanism `CaseView.vue` uses for export errors).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import CaseMetadataCard from '../../../src/renderer/src/components/CaseMetadataCard.vue'
import CohortCombobox from '../../../src/renderer/src/components/CohortCombobox.vue'
import HpoTermSelector from '../../../src/renderer/src/components/HpoTermSelector.vue'
import { useCaseMetadata } from '../../../src/renderer/src/composables/useCaseMetadata'
import { AppStateKey, createAppState } from '../../../src/renderer/src/composables/useAppState'
import { createMockApi } from '../../utils/mock-api'
import { logService } from '../../../src/renderer/src/services/LogService'

vi.mock('../../../src/renderer/src/services/LogService', () => ({
  logService: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    critical: vi.fn()
  }
}))

const vuetify = createVuetify({ components, directives })

// Runtime shape of a main-process SerializableError (src/shared/types/errors.ts).
const fakeSerializableError = {
  code: 'DB_ERROR',
  message: 'UNIQUE constraint failed: cohort_groups.name',
  userMessage: 'A cohort with this name already exists'
}

function mountCard(caseId = 1, options: { attachTo?: HTMLElement } = {}) {
  const state = createAppState()
  // Spy BEFORE mounting: CaseMetadataCard destructures `showSnack` out of
  // useAppState() during setup, capturing the function reference at that
  // point. Spying after mount would replace `state.showSnack` without
  // affecting the reference already captured by the component's closure.
  const showSnackSpy = vi.spyOn(state, 'showSnack')
  const wrapper = mount(CaseMetadataCard, {
    ...options,
    props: { caseId },
    global: {
      plugins: [vuetify],
      provide: {
        [AppStateKey as symbol]: state
      }
    }
  })
  return { wrapper, state, showSnackSpy }
}

describe('CaseMetadataCard — handleCreateCohort', () => {
  beforeEach(() => {
    window.api = createMockApi()
    vi.clearAllMocks()
  })

  afterEach(() => {
    // metadataCache/cohortGroupsCache are module-level singletons shared by
    // every useCaseMetadata() call — reset them so state from one test can't
    // leak into the next.
    useCaseMetadata().clearCache()
  })

  it('shows an error snackbar when creating a duplicate-named cohort fails', async () => {
    window.api.caseMetadata.createCohort = vi.fn().mockResolvedValue(fakeSerializableError)
    const { wrapper, showSnackSpy } = mountCard(1)
    await flushPromises()

    const combobox = wrapper.findComponent(CohortCombobox)
    await combobox.vm.$emit('create:cohort', 'dup')
    await flushPromises()

    expect(showSnackSpy).toHaveBeenCalledWith(
      'A cohort with this name already exists',
      'error',
      expect.objectContaining({ timeout: expect.any(Number) })
    )
    expect(logService.error).toHaveBeenCalled()
    // No unhandled rejection: emit() resolving is enough proof the handler
    // caught the throw rather than letting it propagate.
  })

  it('creates and assigns a cohort without a snackbar on success', async () => {
    window.api.caseMetadata.createCohort = vi.fn().mockResolvedValue({
      id: 7,
      name: 'Trio A',
      description: null,
      created_at: 1_700_000_000_000
    })
    window.api.caseMetadata.assignCohort = vi.fn().mockResolvedValue(undefined)
    const { wrapper, showSnackSpy } = mountCard(1)
    await flushPromises()

    const combobox = wrapper.findComponent(CohortCombobox)
    await combobox.vm.$emit('create:cohort', 'Trio A')
    await flushPromises()

    expect(showSnackSpy).not.toHaveBeenCalled()
    expect(wrapper.emitted('changed')).toBeTruthy()
  })

  it('does not emit changed when a resolved setCohorts error is propagated', async () => {
    window.api.caseMetadata.setCohorts = vi.fn().mockResolvedValue(fakeSerializableError)
    window.api.caseMetadata.getFullMetadata = vi.fn().mockResolvedValue({
      metadata: null,
      cohorts: [],
      hpoTerms: [],
      comments: [],
      metrics: [],
      dataInfo: null,
      externalIds: []
    })
    const { wrapper, showSnackSpy } = mountCard(1)
    await flushPromises()

    await wrapper.findComponent(CohortCombobox).vm.$emit('update:modelValue', [])
    await flushPromises()

    expect(wrapper.emitted('changed')).toBeFalsy()
    expect(showSnackSpy).toHaveBeenCalledWith(
      'A cohort with this name already exists',
      'error',
      expect.objectContaining({ timeout: expect.any(Number) })
    )
  })

  it('does not emit changed when a resolved HPO assignment error is propagated', async () => {
    window.api.caseMetadata.assignHpoTerm = vi.fn().mockResolvedValue(fakeSerializableError)
    const { wrapper, showSnackSpy } = mountCard(1)
    await flushPromises()

    await wrapper
      .findComponent(HpoTermSelector)
      .vm.$emit('add:term', { hpoId: 'HP:0001250', hpoLabel: 'Seizure' })
    await flushPromises()

    expect(wrapper.emitted('changed')).toBeFalsy()
    expect(showSnackSpy).toHaveBeenCalledWith(
      'A cohort with this name already exists',
      'error',
      expect.objectContaining({ timeout: expect.any(Number) })
    )
  })
})

describe('CaseMetadataCard — layout', () => {
  beforeEach(() => {
    window.api = createMockApi()
  })
  afterEach(() => useCaseMetadata().clearCache())

  // Wide HPO chips must wrap, not squeeze the row label into "Phenoty-pes".
  it('keeps the labels of the growing rows from shrinking', async () => {
    const { wrapper } = mountCard(1)
    await flushPromises()
    for (const name of ['Cohorts', 'Phenotypes']) {
      const label = wrapper.findAll('span').find((s) => s.text() === name)
      expect(label?.classes(), name).toContain('flex-shrink-0')
    }
  })
})

describe('CaseMetadataCard — typing a cohort name', () => {
  const EPILEPSY = { id: 1, name: 'Epilepsy', description: null, created_at: 0 }
  const ATAXIA = { id: 2, name: 'Ataxia', description: null, created_at: 0 }
  let groups: (typeof EPILEPSY)[]
  let links: Set<number>

  beforeEach(() => {
    useCaseMetadata().clearCache()
    groups = [EPILEPSY, ATAXIA]
    links = new Set([1])
    window.api = createMockApi()
    Object.assign(window.api.caseMetadata, {
      getFullMetadata: vi.fn(async () => ({
        metadata: null,
        cohorts: groups.filter((g) => links.has(g.id)),
        hpoTerms: []
      })),
      listCohorts: vi.fn(async () => [...groups]),
      createCohort: vi.fn(async (name: string) => {
        const created = { ...EPILEPSY, id: groups.length + 1, name }
        groups.push(created)
        return created
      }),
      assignCohort: vi.fn(async (_case: number, id: number) => void links.add(id)),
      setCohorts: vi.fn(async (_case: number, ids: number[]) => void (links = new Set(ids)))
    })
  })
  afterEach(() => {
    useCaseMetadata().clearCache()
    document.body.innerHTML = ''
  })

  async function typeName(name: string) {
    const { wrapper } = mountCard(1, { attachTo: document.body })
    await flushPromises()
    const input = wrapper
      .findComponent({ name: 'VCombobox' })
      .find<HTMLInputElement>('input[type=text]')
    input.element.focus()
    await flushPromises()
    await input.setValue(name)
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    const chips = wrapper.findComponent(CohortCombobox).findAllComponents({ name: 'VChip' })
    const names = chips.map((chip) => chip.text())
    wrapper.unmount()
    return names
  }

  it('creates a new cohort and adds the case to it', async () => {
    const chips = await typeName('Leukodystrophy')
    expect(groups.map((g) => g.name)).toContain('Leukodystrophy')
    expect([...links].sort()).toEqual([1, 3])
    expect(chips).toEqual(['Epilepsy', 'Leukodystrophy'])
  })

  it('assigns the existing cohort when its name is typed in full', async () => {
    await typeName('Ataxia')
    expect(window.api.caseMetadata.createCohort).not.toHaveBeenCalled()
    expect([...links].sort()).toEqual([1, 2])
  })
})
