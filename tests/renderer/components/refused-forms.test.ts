/**
 * After a save or a deletion was refused, because somebody else stored
 * something meanwhile, a form offers only what works: the next, deliberate
 * attempt succeeds without closing the form.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { Component } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import CommentConflictNotice from '@renderer/components/CommentConflictNotice.vue'
import GeneListEditorDialog from '@renderer/components/case-data-info/GeneListEditorDialog.vue'
import OverviewCohortSection from '@renderer/components/database-overview/OverviewCohortSection.vue'
import OverviewTagsSection from '@renderer/components/database-overview/OverviewTagsSection.vue'
import TagManagementDialog from '@renderer/components/TagManagementDialog.vue'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { refusalOf } from '../helpers/guarded-save'
import { untilRead } from '../helpers/read-pause'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

let api: MockApi
let wrapper: VueWrapper
const showSnack = vi.fn()

async function open(component: Component, props: object = {}): Promise<void> {
  wrapper = mount(component, {
    props,
    global: {
      plugins: [createVuetify({ components, directives }), ...queryPlugins(createQueryPinia())],
      provide: { [AppStateKey as symbol]: { ...createAppState(), showSnack } }
    },
    attachTo: document.body
  })
  await flushPromises()
}
const button = (label: string): HTMLButtonElement =>
  [...document.body.querySelectorAll('button')].findLast(
    (el) => (el.getAttribute('aria-label') ?? el.textContent)?.trim() === label
  )!
async function click(label: string): Promise<void> {
  button(label).click()
  await flushPromises()
}
async function type(label: string, value: string): Promise<void> {
  const input = [...document.body.querySelectorAll('.v-field')]
    .findLast((el) => el.querySelector('label')?.textContent?.includes(label))!
    .querySelector<HTMLInputElement>('input, textarea')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}
const text = (): string => document.body.textContent ?? ''
const isOpen = (title: string): boolean => text().includes(title)

beforeEach(() => {
  showSnack.mockReset()
  api = createMockApi()
  window.api = api as unknown as typeof window.api
})
afterEach(() => {
  wrapper.unmount()
  document.body.innerHTML = ''
})

describe('a tag', () => {
  let stored: { id: number; name: string; color: string } | null
  const listed = () => (stored === null ? [] : [{ ...stored, usage_count: 2 }])

  beforeEach(() => {
    stored = { id: 3, name: 'Follow up', color: '#111111' }
    api.tags.list = vi.fn(async () => (stored === null ? [] : [stored])) as never
    api.tags.update = vi.fn(async (_id: number, updates: object, expected?: ExpectedValues) => {
      const refusal = refusalOf(expected, stored, updates)
      if (refusal === null) stored = { ...stored!, ...updates }
      return refusal ?? stored
    }) as never
    api.tags.delete = vi.fn(async (_id: number, expected?: ExpectedValues) => {
      const refusal = refusalOf(expected, stored)
      if (refusal === null) stored = null
      return refusal ?? undefined
    }) as never
  })

  it('in the database overview is saved over the stored one by a second Save', async () => {
    await open(OverviewTagsSection, { tags: listed() })
    await click('Edit tag')
    await type('Tag Name', 'Ours')
    stored = { id: 3, name: 'Theirs', color: '#222222' }

    await click('Save')
    expect(stored.name).toBe('Theirs')
    expect(showSnack.mock.lastCall?.[0]).toContain('The stored name changed meanwhile')
    expect(wrapper.emitted('refresh')).toHaveLength(1)
    expect(text()).toContain('Edit "Theirs"')

    await click('Save')
    // Their color stays: nobody entered another one here.
    expect(stored).toEqual({ id: 3, name: 'Ours', color: '#222222' })
    expect(isOpen('Edit "')).toBe(false)
  })

  it('in the database overview is deleted by a second attempt', async () => {
    await open(OverviewTagsSection, { tags: listed() })
    await click('Delete tag')
    stored = { id: 3, name: 'Theirs', color: '#111111' }
    await click('Delete')
    expect(stored).not.toBeNull()
    // The dialog around it reads its lists again.
    expect(wrapper.emitted('refresh')).toHaveLength(1)
    await wrapper.setProps({ tags: listed() } as never)

    await untilRead()
    await click('Delete tag')
    expect(text()).toContain('Theirs')
    await click('Delete')
    expect(stored).toBeNull()
  })

  it.each([
    ['the database overview', OverviewTagsSection],
    ['the tag dialog', TagManagementDialog]
  ])(
    'that was deleted meanwhile can no longer be saved in %s, which says so',
    async (_, component) => {
      const isOverview = component === OverviewTagsSection
      await open(component, isOverview ? { tags: listed() } : {})
      if (!isOverview) (wrapper.vm as unknown as { show: () => void }).show()
      await flushPromises()
      await click(isOverview ? 'Edit tag' : 'Edit tag Follow up')
      await type('Tag Name', 'Ours')
      stored = null
      await click('Save')
      expect(showSnack.mock.lastCall?.[0]).toContain('This tag was deleted meanwhile')
      if (isOverview) await wrapper.setProps({ tags: [] } as never)
      expect(text()).toContain('This tag was deleted meanwhile and can no longer be saved.')
      // What was typed can still be copied.
      const typed = [...document.querySelectorAll('input')].map((input) => input.value)
      expect(typed).toContain('Ours')
      expect(button('Save').disabled).toBe(true)
    }
  )
})

describe('a cohort group in the database overview', () => {
  let stored: { id: number; name: string; description: string | null; member_count: number }

  beforeEach(async () => {
    stored = { id: 1, name: 'GroupA', description: null, member_count: 0 }
    api.caseMetadata.updateCohort = vi.fn(
      async (_id: number, updates: object, expected?: ExpectedValues) => {
        const refusal = refusalOf(expected, stored, updates)
        if (refusal === null) stored = { ...stored, ...updates }
        return refusal ?? stored
      }
    ) as never
    await open(OverviewCohortSection, { cohortGroups: [stored] })
    await click('Edit cohort')
    await type('Group Name', 'Mine')
    await type('Description', 'mine too')
  })
  const showStored = () => wrapper.setProps({ cohortGroups: [stored] } as never)

  it('offers Save only while it works', async () => {
    stored = { ...stored, name: 'Theirs', description: 'theirs' }
    expect(button('Save').disabled).toBe(false)
    await click('Save')
    await showStored()
    expect(button('Save').disabled).toBe(true)

    await untilRead()
    // One of the two fields at a time.
    await click('Replace with my value')
    expect(stored.name).toBe('Theirs')
    expect(button('Save').disabled).toBe(true)
    await click('Replace with my value')
    expect(stored).toMatchObject({ name: 'Mine', description: 'mine too' })
    expect(isOpen('Edit "')).toBe(false)
  })

  it('that was deleted meanwhile can no longer be saved, which the form says', async () => {
    await wrapper.setProps({ cohortGroups: [] } as never)
    expect(button('Save').disabled).toBe(true)
    expect(text()).toContain('This group was deleted meanwhile and can no longer be saved.')
  })
})

it.each([true, false])(
  'a gene list is deleted by a second attempt (edited before: %s)',
  async (isEdited) => {
    let genes: string[] | null = ['SCN1A']
    api.geneLists.getGenes = vi.fn(async () => [...genes!]) as never
    api.geneLists.delete = vi.fn(async (_id: number, expected?: ExpectedValues) => {
      const refusal = refusalOf(expected, { genes })
      if (refusal === null) genes = null
      return refusal ?? undefined
    }) as never
    api.geneLists.list = vi.fn(async () => []) as never
    await open(GeneListEditorDialog, {
      modelValue: false,
      editGeneListId: 5,
      geneLists: [{ id: 5, name: 'L', gene_count: 1 }]
    })
    await wrapper.setProps({ modelValue: true } as never)
    await flushPromises()
    if (isEdited) await type('Genes', 'BRCA1')
    genes = ['SCN1A', 'TTN']

    await click('Delete list')
    expect(genes).toEqual(['SCN1A', 'TTN'])
    expect(text()).toContain('Check them and delete it again.')
    expect(text()).toContain('TTN')
    // Not by the second half of a double click.
    expect(button('Delete list').disabled).toBe(true)

    await untilRead()
    await click('Delete list')
    expect(genes).toBeNull()
  }
)

// A click aimed at Save, or at an older stored text, must not decide about what was just stored.
it('the buttons of a notice wait until the stored text could be read, also a newer one', async () => {
  await open(CommentConflictNotice, { stored: 'theirs' })
  const isOffered = (): boolean[] =>
    ['Replace with my text', 'Keep the stored text'].map((label) => !button(label).disabled)
  expect(isOffered()).toEqual([false, false])
  await untilRead()
  expect(isOffered()).toEqual([true, true])
  await wrapper.setProps({ stored: 'newer' } as never)
  expect(isOffered()).toEqual([false, false])
  await click('Replace with my text')
  expect(wrapper.emitted('replace')).toBeUndefined()
  await untilRead()
  await click('Replace with my text')
  expect(wrapper.emitted('replace')).toHaveLength(1)
})
