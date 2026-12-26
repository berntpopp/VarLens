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

import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import { refusalOf } from '../helpers/guarded-save'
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
import { untilRead } from '../helpers/read-pause'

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

  it('does not emit changed when a resolved cohort error is propagated', async () => {
    window.api.caseMetadata.removeCohort = vi.fn().mockResolvedValue(fakeSerializableError)
    window.api.caseMetadata.getFullMetadata = vi.fn().mockResolvedValue({
      metadata: null,
      cohorts: [{ id: 1, name: 'Epilepsy', description: null, created_at: 0 }],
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
      assignCohort: vi.fn(async (_case: number, id: number) => void links.add(id))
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

describe('CaseMetadataCard: age and date of birth', () => {
  /** Stored by case id, over the values that every case has. */
  let changes: Map<number, object>
  /** The saves that were not refused. */
  let saves: unknown[]
  const upsert = vi.fn(async (caseId: number, patch: object, expected?: ExpectedValues) => {
    const refusal = refusalOf(expected, stored(caseId), patch)
    if (refusal !== null) return refusal
    saves.push([caseId, patch])
    changes.set(caseId, { ...changes.get(caseId), ...patch })
    return stored(caseId)
  })
  const stored = (caseId: number) => ({
    case_id: caseId,
    affected_status: 'affected',
    sex: 'female',
    age: 30,
    date_of_birth: '1990-05-01',
    ...changes.get(caseId)
  })

  beforeEach(() => {
    window.api = createMockApi()
    vi.clearAllMocks()
    changes = new Map()
    saves = []
    window.api.caseMetadata.upsert = upsert as never
    window.api.caseMetadata.get = vi.fn(async (caseId: number) => stored(caseId)) as never
    window.api.caseMetadata.getFullMetadata = vi.fn(async (caseId: number) => ({
      metadata: stored(caseId),
      cohorts: [],
      hpoTerms: []
    })) as never
  })
  afterEach(() => useCaseMetadata().clearCache())

  async function card() {
    const { wrapper } = mountCard(1, { attachTo: document.body })
    await flushPromises()
    const input = (label: string) => wrapper.find<HTMLInputElement>(`input[aria-label="${label}"]`)
    return { wrapper, age: () => input('Age in years'), dob: () => input('Date of birth') }
  }

  it('saves a typed age once, when the field is left, with a comma or a point', async () => {
    const { wrapper, age } = await card()
    for (const text of ['0', '0,', '0,5']) await age().setValue(text)
    await flushPromises()
    expect(upsert).not.toHaveBeenCalled()
    await age().trigger('blur')
    await flushPromises()
    expect(saves).toEqual([[1, { age: 0.5 }]])
    expect(age().element.value).toBe('0.5')
    wrapper.unmount()
  })

  it('keeps the stored age when the entry is no number, and says so', async () => {
    const { wrapper, age } = await card()
    await age().setValue('1,000.5')
    await age().trigger('blur')
    await flushPromises()
    expect(upsert).not.toHaveBeenCalled()
    expect(useCaseMetadata().getMetadata(1)?.metadata?.age).toBe(30)
    expect(wrapper.text()).toContain('Enter a plain number')
    wrapper.unmount()
  })

  it('saves an age for the case it was typed for, when another case opens', async () => {
    const { wrapper, age } = await card()
    await age().setValue('31')
    await wrapper.setProps({ caseId: 2 })
    await flushPromises()
    expect(saves).toEqual([[1, { age: 31 }]])
    expect(age().element.value).toBe('30')
    wrapper.unmount()
  })

  it('saves a date of birth when the field is left, but no half-typed one', async () => {
    const { wrapper, dob } = await card()
    const validity = vi.spyOn(dob().element, 'validity', 'get')
    // What a browser reports for a date with a segment missing.
    validity.mockReturnValue({ badInput: true } as ValidityState)
    await dob().setValue('')
    await dob().trigger('blur')
    await flushPromises()
    expect(upsert).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Enter a full date.')

    validity.mockReturnValue({ badInput: false } as ValidityState)
    await dob().setValue('1991-06-02')
    expect(upsert).not.toHaveBeenCalled()
    await dob().trigger('blur')
    await flushPromises()
    expect(saves).toEqual([[1, { date_of_birth: '1991-06-02' }]])
    expect(wrapper.text()).not.toContain('Enter a full date.')
    wrapper.unmount()
  })

  describe('changed by another user while it is typed', () => {
    const conflict = (wrapper: { find: (s: string) => { exists(): boolean; text(): string } }) =>
      wrapper.find('[data-testid="comment-conflict"]')
    async function storeElsewhere(patch: object): Promise<void> {
      changes.set(1, patch)
      useCaseMetadata().readChangedMetadata(1)
      await flushPromises()
    }
    async function choose(wrapper: Awaited<ReturnType<typeof card>>['wrapper'], label: string) {
      await untilRead()
      const button = wrapper.findAll('button').find((b) => b.text() === label)
      await button!.trigger('click')
      await flushPromises()
    }

    it('an idle field shows the new value', async () => {
      const { wrapper, age, dob } = await card()
      await storeElsewhere({ age: 35, date_of_birth: '1985-01-02' })
      expect(age().element.value).toBe('35')
      expect(dob().element.value).toBe('1985-01-02')
      wrapper.unmount()
    })

    it('a typed age stays, is not saved over the new one, and the user decides', async () => {
      const { wrapper, age } = await card()
      await age().trigger('focusin')
      await age().setValue('31')
      await storeElsewhere({ age: 35 })
      expect(age().element.value).toBe('31')
      await age().trigger('blur')
      await age().trigger('focusout')
      await flushPromises()
      expect(saves).toEqual([])
      expect(age().element.value).toBe('31')
      expect(conflict(wrapper).text()).toContain('The stored age changed meanwhile.')
      expect(conflict(wrapper).text()).toContain('35')

      await choose(wrapper, 'Replace with my value')
      expect(saves).toEqual([[1, { age: 31 }]])
      expect(conflict(wrapper).exists()).toBe(false)
      wrapper.unmount()
    })

    it('a typed date of birth can give way to the stored one', async () => {
      const { wrapper, dob } = await card()
      await dob().trigger('focusin')
      await dob().setValue('1991-06-02')
      await storeElsewhere({ date_of_birth: '1985-01-02' })
      expect(dob().element.value).toBe('1991-06-02')
      await dob().trigger('blur')
      await dob().trigger('focusout')
      await flushPromises()
      await choose(wrapper, 'Keep the stored value')
      expect(saves).toEqual([])
      expect(dob().element.value).toBe('1985-01-02')
      expect(conflict(wrapper).exists()).toBe(false)
      wrapper.unmount()
    })

    it('a change that is not shown yet is not replaced either', async () => {
      const { wrapper, age } = await card()
      await age().trigger('focusin')
      await age().setValue('31')
      changes.set(1, { age: 35 })
      await age().trigger('blur')
      await age().trigger('focusout')
      await flushPromises()
      expect(upsert.mock.calls[0][2]).toEqual({ age: ['30'] })
      expect(saves).toEqual([])
      expect(conflict(wrapper).text()).toContain('35')
      wrapper.unmount()
    })
  })
})
