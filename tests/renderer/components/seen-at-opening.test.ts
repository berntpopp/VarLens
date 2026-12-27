/* eslint-disable vue/one-component-per-file */
/**
 * A menu or a question stays open for a while. Another user's change that a
 * live update brings meanwhile was not in view when the user began to decide:
 * it must not be replaced or deleted unseen. Neither must one that came just before
 * the opening. The next, deliberate attempt works.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, provide, ref, type Component } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'

import AnnotationDialogs from '@renderer/components/AnnotationDialogs.vue'
import CaseMetadataCard from '@renderer/components/CaseMetadataCard.vue'
import CommentsSection from '@renderer/components/CommentsSection.vue'
import PanelManagerDialog from '@renderer/components/panels/PanelManagerDialog.vue'
import PresetManageDialog from '@renderer/components/PresetManageDialog.vue'
import AnnotationsCell from '@renderer/components/table-cells/AnnotationsCell.vue'
import BulkTriageActionBar from '@renderer/components/variant-table/BulkTriageActionBar.vue'
import {
  _resetAnnotationsForTesting,
  AnnotationBuildKey,
  useAnnotations
} from '@renderer/composables/useAnnotations'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { useBulkTriageSelection } from '@renderer/composables/useBulkTriageSelection'
import { useCaseMetadata } from '@renderer/composables/useCaseMetadata'
import { useFilterPresetActions } from '@renderer/composables/useFilterPresetActions'
import { readChangedPresets } from '@renderer/composables/useFilterPresetStore'
import { _resetPanelManagerState, usePanelManager } from '@renderer/composables/usePanelManager'
import type { AnnotationScope } from '../../../src/shared/types/annotations'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import type { CaseHpoTerm } from '../../../src/shared/types/api'
import { createMockApi } from '../../utils/mock-api'
import { AnnotationDatabase, cacheAnnotation } from '../helpers/annotation-database'
import { caseRow, globalRow } from '@renderer/composables/annotation-cache'
import { refusalOf } from '../helpers/guarded-save'
import { letPass } from '../helpers/read-pause'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

const VARIANT = { id: 42, case_id: 1, chr: '1', pos: 5, ref: 'A', alt: 'G' }
const showSnack = vi.fn()
let wrapper: VueWrapper

function show(component: Component, props: object = {}): void {
  wrapper = mount(component, {
    props,
    global: {
      plugins: [createVuetify({ components, directives }), ...queryPlugins(createQueryPinia())],
      provide: { [AppStateKey as symbol]: { ...createAppState(), showSnack } },
      stubs: { AcmgEvidenceDialog: true, HpoDataRow: true }
    },
    attachTo: document.body
  })
}

async function click(selector: string, text = ''): Promise<void> {
  const element = [...document.body.querySelectorAll<HTMLElement>(selector)].findLast((el) =>
    (el.textContent ?? '').includes(text)
  )
  if (element === undefined) throw new Error(`no ${selector} "${text}"`)
  element.click()
  await flushPromises()
}
/** A menu that has just closed ignores the first clicks on its button. */
async function openMenu(selector: string): Promise<void> {
  await vi.waitFor(async () => {
    await click(selector)
    expect(document.querySelector('.v-overlay--active')).not.toBeNull()
  })
}
const JUST_BEFORE = 'just before the opening'
const TIMES = [JUST_BEFORE, 'meanwhile']
/** Another user's change arrives just before the menu or question opens, or while it is open. */
async function openAndChange(
  when: string,
  open: () => Promise<void>,
  change: () => unknown
): Promise<void> {
  if (when === JUST_BEFORE) letPass(5000)
  else await open()
  await change()
  await flushPromises()
  if (when === JUST_BEFORE) {
    letPass(50)
    await open()
  }
}
const lastMessage = (): string => showSnack.mock.lastCall?.[0] ?? ''

beforeEach(() => {
  showSnack.mockReset()
  _resetAnnotationsForTesting()
  _resetPanelManagerState()
})
afterEach(() => {
  wrapper.unmount()
  document.body.innerHTML = ''
})

describe('an ACMG class', () => {
  let db: AnnotationDatabase
  beforeEach(() => (db = new AnnotationDatabase()))

  it.each<[AnnotationScope, string]>([
    ['case', TIMES[0]],
    ['case', TIMES[1]],
    ['all', TIMES[0]],
    ['all', TIMES[1]]
  ])('picked in the row menu (scope %s, stored %s)', async (scope, when) => {
    const isGlobal = scope === 'all'
    const row = isGlobal ? globalRow('GRCh38', VARIANT)! : caseRow(1, 42, VARIANT)
    const inDb = () =>
      isGlobal ? db.globalAnnotation('GRCh38', VARIANT) : db.caseAnnotation(1, 42)
    const dialogs = ref<InstanceType<typeof AnnotationDialogs> | null>(null)
    const Row = defineComponent({
      setup() {
        const annotationActions = { ...useAnnotations(), ...useAcmgUndo() }
        return () => [
          h(AnnotationsCell, {
            isStarred: false,
            hasComment: false,
            acmgClassification: null,
            annotationScope: scope,
            variant: VARIANT as never,
            onAcmgSelect: (...pick) =>
              void dialogs.value?.handleQuickAcmgSelect(VARIANT as never, ...pick)
          }),
          h(AnnotationDialogs, {
            ref: dialogs,
            caseId: 1,
            annotationScope: scope,
            annotationActions
          })
        ]
      }
    })
    show(
      defineComponent({
        setup() {
          provide(AnnotationBuildKey, () => 'GRCh38')
          return () => h(Row)
        }
      })
    )
    cacheAnnotation(row, null)
    const open = () => openMenu('[aria-haspopup="menu"]')
    await openAndChange(when, open, () => {
      if (isGlobal) db.seedGlobal('GRCh38', VARIANT, { acmg_classification: 'Pathogenic' })
      else db.seedCase(1, 42, { acmg_classification: 'Pathogenic' })
      cacheAnnotation(row, inDb())
    })
    await click('.v-overlay .v-chip', 'LB')
    expect(inDb()?.acmg_classification).toBe('Pathogenic')
    expect(lastMessage()).toContain('it is now stored as Pathogenic')

    letPass(2000)
    await open()
    await click('.v-overlay .v-chip', 'LB')
    expect(inDb()?.acmg_classification).toBe('Likely benign')
  })

  it.each(TIMES)('picked for several rows (stored %s)', async (when) => {
    const rows = [VARIANT, { ...VARIANT, id: 43, pos: 6 }]
    let bulk!: ReturnType<typeof useBulkTriageSelection<(typeof rows)[number]>>
    show(
      defineComponent({
        setup() {
          bulk = useBulkTriageSelection({ items: () => rows, getItemId: (v) => v.id, caseId: 1 })
          return () =>
            h(BulkTriageActionBar, {
              selectedCount: bulk.selectedCount.value,
              // As in the tables, under its name before and after this fix.
              ...({ shownClasses: bulk.shownClasses } as object),
              onApply: bulk.applyBulkTriage
            })
        }
      })
    )
    for (const row of rows) cacheAnnotation(caseRow(1, row.id, row), null)
    bulk.toggleSelectAll(true)
    await flushPromises()
    const open = () => openMenu('[data-testid="bulk-action-acmg"]')
    await openAndChange(when, open, () => {
      db.seedCase(1, 43, { acmg_classification: 'Pathogenic' })
      cacheAnnotation(caseRow(1, 43, rows[1]), db.caseAnnotation(1, 43))
    })
    await click('[data-testid="bulk-acmg-option-lb"]')
    expect(db.caseAnnotation(1, 43)?.acmg_classification).toBe('Pathogenic')
    expect(lastMessage()).toContain('1 selected variant(s) was changed meanwhile')

    letPass(2000)
    await open()
    await click('[data-testid="bulk-acmg-option-lb"]')
    expect(db.caseAnnotation(1, 43)?.acmg_classification).toBe('Likely benign')
  })
})

describe('case metadata', () => {
  let metadata: Record<string, unknown>
  let terms: CaseHpoTerm[]
  const statusOf = (term: CaseHpoTerm | undefined): string | null =>
    term === undefined ? null : term.excluded ? 'excluded' : term.key ? 'key' : 'present'

  beforeEach(async () => {
    metadata = { case_id: 1, sex: 'unknown', affected_status: 'unknown' }
    terms = [{ id: 1, case_id: 1, hpo_id: 'HP:0001250', hpo_label: 'Seizure', created_at: 0 }].map(
      (term) => ({ ...term, excluded: false, key: false }) as CaseHpoTerm
    )
    const api = createMockApi()
    Object.assign(api.caseMetadata, {
      getFullMetadata: vi.fn(async () => ({
        metadata: { ...metadata },
        cohorts: [],
        hpoTerms: [...terms]
      })),
      upsert: vi.fn(async (_id: number, updates: object, expected?: ExpectedValues) => {
        const refusal = refusalOf(expected, metadata, updates)
        return refusal ?? { ...Object.assign(metadata, updates) }
      }),
      assignHpoTerm: vi.fn(
        async (
          ...[, , , flags, expected]: [number, string, string, object, ExpectedValues | undefined]
        ) => {
          const next = { ...terms[0], ...flags }
          const refusal = refusalOf(
            expected,
            { status: statusOf(terms[0]) },
            { status: statusOf(next) }
          )
          if (refusal === null) terms = [next]
          return refusal ?? next
        }
      ),
      removeHpoTerm: vi.fn(async (_id: number, _term: string, expected?: ExpectedValues) => {
        const refusal = refusalOf(expected, { status: statusOf(terms[0]) }, { status: null })
        if (refusal === null) terms = []
        return refusal ?? undefined
      })
    })
    window.api = api as unknown as typeof window.api
    show(CaseMetadataCard, { caseId: 1 })
    await flushPromises()
  })
  afterEach(() => useCaseMetadata().clearCache())

  async function changeElsewhere(change: () => void): Promise<void> {
    change()
    useCaseMetadata().readChangedMetadata(1)
    await flushPromises()
  }
  const open = async (label: string): Promise<void> => {
    document.body
      .querySelector(`[aria-label="${label}"]`)!
      .closest('.v-field')!
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(document.querySelector('.v-overlay--active')).not.toBeNull())
  }

  it.each(
    TIMES.flatMap((when) => [
      ['Sex', when, 'sex', 'male', 'female', 'Female'],
      ['Affected status', when, 'affected_status', 'affected', 'unaffected', 'Unaffected']
    ])
  )('%s: not over a value stored %s', async (label, when, field, ...rest) => {
    const [theirs, mine, option] = rest
    await openAndChange(
      when,
      () => open(label),
      () => changeElsewhere(() => (metadata = { ...metadata, [field]: theirs }))
    )
    await click('.v-overlay--active .v-list-item', option)
    expect(metadata[field]).toBe(theirs)
    expect(lastMessage()).toContain('changed meanwhile, so yours was not saved')

    letPass(2000)
    await open(label)
    await click('.v-overlay--active .v-list-item', option)
    expect(metadata[field]).toBe(mine)
  })

  it.each(
    TIMES.flatMap((when): Array<[string, string, string | null]> => [
      ['Excluded', when, 'excluded'],
      ['Remove', when, null]
    ])
  )('HPO term, %s: not over a status set %s', async (item, when, mine) => {
    const openTerm = () => openMenu('[data-testid="hpo-chip-HP:0001250"]')
    await openAndChange(when, openTerm, () =>
      changeElsewhere(() => (terms = [{ ...terms[0], key: true }]))
    )
    await click('.v-overlay--active .v-list-item', item)
    expect(statusOf(terms[0])).toBe('key')
    expect(lastMessage()).toContain('The stored HPO term changed meanwhile')

    letPass(2000)
    await openTerm()
    await click('.v-overlay--active .v-list-item', item)
    expect(statusOf(terms[0])).toBe(mine)
  })

  it('a menu that opens while an own save is on its way has seen that save', async () => {
    const { upsert } = window.api.caseMetadata
    let answer = (): void => undefined
    const held = new Promise<void>((resolve) => (answer = resolve))
    const store = vi.mocked(upsert).getMockImplementation()!
    vi.mocked(upsert).mockImplementationOnce(async (...args) => {
      await held
      return store(...args)
    })
    await open('Sex')
    await click('.v-overlay--active .v-list-item', 'Male')
    await vi.waitFor(() => expect(document.querySelector('.v-overlay--active')).toBeNull())
    await open('Sex')
    await click('.v-overlay--active .v-list-item', 'Other')
    answer()
    await flushPromises()
    expect(metadata.sex).toBe('other')
    expect(showSnack).not.toHaveBeenCalled()
  })
})

describe.each(TIMES)('a question before deleting, another change stored %s', (when) => {
  it('a gene panel', async () => {
    let stored = { id: 1, name: 'Cardio', source: 'manual', gene_count: 1, updated_at: 1 }
    const api = createMockApi()
    const remove = vi.fn(async (_id: number, expected?: ExpectedValues) =>
      expected === undefined ? {} : (refusalOf(expected, stored) ?? {})
    )
    Object.assign(api.panels, { list: vi.fn(async () => [{ ...stored }]), delete: remove })
    window.api = api as unknown as typeof window.api
    show(PanelManagerDialog, { modelValue: true })
    await flushPromises()
    const ask = () => click('[aria-label="Delete"]')
    await openAndChange(when, ask, () => {
      stored = { ...stored, updated_at: 2 }
      return usePanelManager().loadPanels()
    })
    await click('.v-overlay--active button', 'Delete')
    expect(remove).toHaveBeenLastCalledWith(1, { updated_at: [1] })
    expect(document.body.textContent).toContain('The panel was changed meanwhile')

    letPass(2000)
    await ask()
    await click('.v-overlay--active button', 'Delete')
    expect(remove).toHaveBeenLastCalledWith(1, { updated_at: [2] })
    expect(wrapper.emitted('panelsChanged')).toHaveLength(1)
  })

  it('a filter preset', async () => {
    let stored = { id: 5, name: 'CADD 20', description: null, filterJson: { minCadd: 20 } }
    const remove = vi.fn(async (_id: number, expected: ExpectedValues) =>
      refusalOf(expected, stored)
    )
    const api = createMockApi()
    Object.assign(api.presets, {
      list: vi.fn(async () => [{ ...stored, isVisible: true }]),
      delete: remove
    })
    window.api = api as unknown as typeof window.api
    show(
      defineComponent({
        setup() {
          const { allPresets, handleDeletePreset } = useFilterPresetActions({
            view: 'case',
            filters: ref({} as never),
            impactPresets: ref([]),
            canUsePresets: async () => true
          })
          return () =>
            h(PresetManageDialog, {
              modelValue: true,
              presets: allPresets.value,
              onDelete: handleDeletePreset
            })
        }
      })
    )
    await flushPromises()
    const ask = () => click('[aria-label="Delete preset"]')
    await openAndChange(when, ask, () => {
      stored = { ...stored, filterJson: { minCadd: 25 } }
      return wrapper.vm.$.appContext.app.runWithContext(readChangedPresets)
    })
    await click('.v-overlay--active button', 'Delete')
    expect(remove.mock.lastCall?.[1].filterJson).toEqual([{ minCadd: 20 }])
    expect(lastMessage()).toContain('The preset was changed meanwhile')

    letPass(2000)
    await ask()
    await click('.v-overlay--active button', 'Delete')
    expect(remove.mock.lastCall?.[1].filterJson).toEqual([{ minCadd: 25 }])
  })

  it('a comment', async () => {
    const db = new AnnotationDatabase()
    const inDb = () => db.caseAnnotation(1, 42)
    db.seedCase(1, 42, { per_case_comment: 'old' })
    show(CommentsSection, { variant: VARIANT, caseId: 1, mode: 'case' })
    await flushPromises()
    const ask = () => click('[aria-label="Delete case comment"]')
    await openAndChange(when, ask, () => {
      db.seedCase(1, 42, { per_case_comment: 'theirs' })
      cacheAnnotation(caseRow(1, 42, VARIANT), inDb())
    })
    await click('.v-overlay--active button', 'Delete')
    expect(inDb()?.per_case_comment).toBe('theirs')
    expect(lastMessage()).toContain('This comment was changed meanwhile')

    letPass(2000)
    await ask()
    await click('.v-overlay--active button', 'Delete')
    expect(inDb()?.per_case_comment).toBeNull()
  })
})
