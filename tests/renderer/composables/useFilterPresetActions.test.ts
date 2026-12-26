/**
 * Presets that filter by what a case has (tags, scope, inheritance), in the case
 * view and in the cohort view: the family and the annotation scope differ there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createViewFilterState } from '../../../src/shared/filters/filterDefaults'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import type { FilterState } from '../../../src/shared/types/filters'
import { AppStateKey } from '../../../src/renderer/src/composables/useAppState'
import { useFilterPresetActions } from '../../../src/renderer/src/composables/useFilterPresetActions'
import { __resetFilterPresetStoreForTest } from '../../../src/renderer/src/composables/useFilterPresetStore'
import { refusalOf } from '../helpers/guarded-save'
import { createMockApi } from '../../utils/mock-api'
import { createQueryPinia, queryPlugins } from '../helpers/with-queries'

const preset = (id: number, name: string, filterJson: Partial<FilterState>) => ({
  id,
  name,
  description: null,
  filterJson,
  kind: 'filter',
  isBuiltIn: false,
  isVisible: true,
  sortOrder: id,
  createdAt: 0,
  updatedAt: 0
})
const PRESETS = [
  preset(1, 'De novo', { inheritanceModes: ['de_novo'], maxGnomadAf: 0.01 }),
  preset(2, 'Starred here', { starredOnly: true, annotationScope: 'case' }),
  preset(3, 'Starred anywhere', { starredOnly: true, annotationScope: 'all' }),
  preset(4, 'Family 5', { inheritanceModes: ['de_novo'], analysisGroupId: 5 }),
  preset(5, 'CADD 20', { minCadd: 20 }),
  preset(6, 'CADD 30', { minCadd: 30 }),
  preset(7, 'High', { consequences: ['HIGH'], maxInternalAf: 0.05 }),
  preset(8, 'Moderate', { consequences: ['MODERATE'], funcs: ['stop_gained'] })
]

let host: VueWrapper
let getForCase: ReturnType<typeof vi.fn>
const showSnack = vi.fn()

beforeEach(() => {
  __resetFilterPresetStoreForTest()
  showSnack.mockReset()
  window.api = createMockApi() as unknown as typeof window.api
  window.api.presets.list = vi.fn(async () => PRESETS) as never
  getForCase = vi.fn(async () => null)
  window.api.analysisGroups.getForCase = getForCase as never
})
afterEach(() => host.unmount())

async function open(view: 'case' | 'cohort') {
  const filters = ref(createViewFilterState(view))
  const impact = ref<string[]>([])
  let actions!: ReturnType<typeof useFilterPresetActions>
  const Host = defineComponent({
    setup() {
      actions = useFilterPresetActions({
        view,
        filters,
        impactPresets: impact,
        canUsePresets: async () => true,
        caseId: view === 'case' ? () => 11 : undefined
      })
      return () => null
    }
  })
  host = mount(Host, {
    global: {
      plugins: queryPlugins(createQueryPinia()),
      provide: { [AppStateKey as symbol]: { showSnack } }
    }
  })
  await actions.loadPresets()
  const toggle = async (id: number) => {
    await actions.handlePresetToggle(id)
    await flushPromises()
  }
  return { filters, impact, actions, toggle }
}

describe('a segregation preset', () => {
  it('uses the family of the open case', async () => {
    getForCase.mockResolvedValue({ id: 3, name: 'Smith' })
    const { filters, actions, toggle } = await open('case')
    await toggle(4)
    expect(getForCase).toHaveBeenCalledWith(11)
    expect(filters.value).toMatchObject({ inheritanceModes: ['de_novo'], analysisGroupId: 3 })
    expect(actions.isPresetActive(4)).toBe(true)
  })

  it('is not applied to a case without a family, and the user is told', async () => {
    const { filters, actions, toggle } = await open('case')
    await toggle(1)
    expect(actions.isPresetActive(1)).toBe(false)
    expect(filters.value).toEqual(createViewFilterState('case'))
    expect(showSnack).toHaveBeenCalledWith(expect.stringContaining('"De novo"'), 'warning')
  })

  // The chip went off, but its filter stayed and hid variants unseen.
  it('lets another preset be turned off while it is on', async () => {
    getForCase.mockResolvedValue({ id: 3, name: 'Smith' })
    const { filters, actions, toggle } = await open('case')
    await toggle(1)
    await toggle(5)
    expect(filters.value.minCadd).toBe(20)
    await toggle(5)
    expect(actions.isPresetActive(5)).toBe(false)
    expect(filters.value).toMatchObject({ minCadd: null, inheritanceModes: ['de_novo'] })
    getForCase.mockResolvedValue(null)
    await toggle(1)
    expect(actions.isPresetActive(1)).toBe(false)
    expect(filters.value.inheritanceModes).toEqual([])
  })

  it('stays off when it is clicked again while the family is read', async () => {
    let answer!: (family: object) => void
    getForCase.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { filters, actions } = await open('case')
    const first = actions.handlePresetToggle(1)
    await flushPromises()
    await actions.handlePresetToggle(1)
    answer({ id: 3, name: 'Smith' })
    await first
    expect(actions.isPresetActive(1)).toBe(false)
    expect(filters.value).toEqual(createViewFilterState('case'))
  })

  it('uses any family in the cohort view, or the one it was saved with', async () => {
    const { filters, toggle } = await open('cohort')
    await toggle(1)
    expect(filters.value).toMatchObject({ inheritanceModes: ['de_novo'], analysisGroupId: null })
    await toggle(1)
    await toggle(4)
    expect(filters.value.analysisGroupId).toBe(5)
    await toggle(4)
    expect(filters.value).toEqual(createViewFilterState('cohort'))
    expect(getForCase).not.toHaveBeenCalled()
  })
})

// "Ultra-rare loss-of-function" with "Rare in population" filtered by AF <= 1%.
describe.each(['case', 'cohort'] as const)('limits of several presets, %s view', (view) => {
  const LIMITS: Array<[keyof FilterState, strict: number, loose: number]> = [
    ['maxGnomadAf', 0.00001, 0.01],
    ['maxInternalAf', 0.01, 0.05],
    ['maxCarriers', 1, 3],
    ['minCadd', 30, 20],
    ...(view === 'cohort' ? ([['minCarriers', 5, 2]] as const) : [])
  ].map((limit) => [...limit] as [keyof FilterState, number, number])

  it.each(LIMITS)('%s: the strictest counts, in any order', async (key, strict, loose) => {
    window.api.presets.list = vi.fn(async () => [
      preset(1, 'Strict', { [key]: strict }),
      preset(2, 'Loose', { [key]: loose }),
      preset(3, 'Strict too', { [key]: strict })
    ]) as never
    const { filters, toggle } = await open(view)
    for (const [id, expected] of [
      [2, loose],
      [1, strict], // before the loose one in the list
      [1, loose],
      [3, strict], // after it
      [2, strict],
      [3, null]
    ] as const) {
      await toggle(id)
      expect(filters.value[key]).toBe(expected)
    }
  })

  it('de novo thresholds: the strictest of each', async () => {
    const inheritanceModes = ['de_novo']
    window.api.presets.list = vi.fn(async () => [
      preset(1, 'A', { inheritanceModes, deNovoMinGq: 30, deNovoMinDp: 5, deNovoMinAb: 0.3 }),
      preset(2, 'B', { inheritanceModes, deNovoMinGq: 20, deNovoMinDp: 10, deNovoMinAb: 0.2 }),
      preset(3, 'C', { inheritanceModes, deNovoMaxParentAb: 0.02 }),
      preset(4, 'D', { inheritanceModes, deNovoMaxParentAb: 0.05 })
    ]) as never
    getForCase.mockResolvedValue({ id: 3, name: 'Smith' })
    const { filters, toggle } = await open(view)
    for (const id of [1, 2, 3, 4]) await toggle(id)
    expect(filters.value).toMatchObject({
      deNovoMinGq: 30,
      deNovoMinDp: 10,
      deNovoMinAb: 0.3,
      deNovoMaxParentAb: 0.02
    })
  })
})

describe('filters set by hand', () => {
  it('stay when a preset is turned on and off', async () => {
    const { filters, toggle } = await open('cohort')
    const byHand = { inheritanceModes: ['de_novo'], analysisGroupId: 7, tagIds: [3] }
    Object.assign(filters.value, byHand)
    await toggle(5)
    expect(filters.value).toMatchObject({ ...byHand, minCadd: 20 })
    await toggle(5)
    expect(filters.value).toMatchObject({ ...byHand, minCadd: null })
  })

  it('do not end the presets that together set another field', async () => {
    const { filters, actions, toggle } = await open('cohort')
    await toggle(5)
    await toggle(6)
    filters.value.starredOnly = true
    await flushPromises()
    expect([actions.isPresetActive(5), actions.isPresetActive(6)]).toEqual([true, true])
    filters.value.minCadd = 10
    await flushPromises()
    expect([actions.isPresetActive(5), actions.isPresetActive(6)]).toEqual([false, false])
  })

  it('end only the presets that set the edited field, also at the next edit', async () => {
    const { filters, impact, actions, toggle } = await open('case')
    await toggle(7)
    await toggle(8)
    filters.value.maxInternalAf = 0.1
    await flushPromises()
    filters.value.minCadd = 10
    await flushPromises()
    expect([actions.isPresetActive(7), actions.isPresetActive(8)]).toEqual([false, true])
    // The list is not narrowed by an edit or a click that is about something else.
    await toggle(5)
    expect(impact.value).toEqual(['HIGH', 'MODERATE'])
    impact.value = ['HIGH']
    await flushPromises()
    expect(actions.isPresetActive(8)).toBe(false)
  })
})

// In the case view the scope also decides where a new star, class or comment is saved.
describe('the annotation scope of a preset', () => {
  it.each([
    [3, 'case', 'All'],
    [2, 'all', 'Case']
  ] as const)('case view: preset %i keeps the scope %s, and says so', async (id, own, saved) => {
    const { filters, actions, toggle } = await open('case')
    filters.value.annotationScope = own
    await toggle(id)
    expect(filters.value).toMatchObject({ starredOnly: true, annotationScope: own })
    expect(actions.isPresetActive(id)).toBe(true)
    expect(showSnack).toHaveBeenCalledWith(expect.stringContaining(`scope ${saved}.`), 'warning')
    filters.value.minCadd = 5
    await flushPromises()
    expect(actions.isPresetActive(id)).toBe(true)
    await toggle(id)
    expect(filters.value).toMatchObject({ starredOnly: false, annotationScope: own })
    expect(showSnack).toHaveBeenCalledTimes(1)
  })

  it('cohort view: is set, and the scope from before comes back, also in a new filter bar', async () => {
    const first = await open('cohort')
    await first.toggle(2)
    expect(first.filters.value).toMatchObject({ starredOnly: true, annotationScope: 'case' })
    host.unmount()
    const { filters, toggle } = await open('cohort')
    Object.assign(filters.value, first.filters.value)
    await toggle(2)
    expect(filters.value).toMatchObject({ starredOnly: false, annotationScope: 'all' })
    expect(showSnack).not.toHaveBeenCalled()
  })

  it('cohort view: comes back also after a preset was used in the case view', async () => {
    const cohort = await open('cohort')
    const cohortHost = host
    await cohort.toggle(2)
    const inCase = await open('case')
    await inCase.toggle(5)
    await inCase.toggle(5)
    await cohort.toggle(2)
    expect(cohort.filters.value.annotationScope).toBe('all')
    cohortHost.unmount()
  })

  it('stays as the user sets it after the preset has ended', async () => {
    const { filters, actions, toggle } = await open('cohort')
    await toggle(2)
    filters.value.starredOnly = false
    await flushPromises()
    expect(actions.isPresetActive(2)).toBe(false)
    await toggle(1)
    expect(filters.value.annotationScope).toBe('case')
  })
})

// The rules in presetRules.ts: the applied filter is what the active presets set plus what is set by hand.
describe.each(['case', 'cohort'] as const)('any order of clicks and edits, %s view', (view) => {
  type Fields = Record<string, unknown>
  const ANY = [
    ...PRESETS,
    preset(9, 'Tag', { tagIds: [1], maxGnomadAf: 0.001 }),
    preset(10, 'Compound', { inheritanceModes: ['compound_het'], tagIds: [2] }),
    preset(11, 'Before #504', createViewFilterState(view, { tagIds: [3], minCadd: 25 })),
    preset(12, 'Loose', { maxGnomadAf: 0.05, maxInternalAf: 0.1, maxCarriers: 9, minCarriers: 1 }),
    preset(13, 'Strict', { maxGnomadAf: 0.00001, maxCarriers: 2, minCarriers: 4 }),
    preset(14, 'Loose too', { maxCarriers: 5, minCarriers: 2, minCadd: 5 })
  ]
  const EDITS: Array<[string, unknown]> = [
    ['maxGnomadAf', 0.05],
    ['minCadd', 11],
    ['minCadd', 20],
    ['minCadd', null],
    ['tagIds', [3, 9]],
    ['starredOnly', true],
    ['funcs', []],
    ['inheritanceModes', ['homozygous']],
    ['consequences', ['LOW']],
    ['annotationScope', 'case'],
    ['maxCarriers', 4]
  ]
  const ofCase = ['annotationScope', 'analysisGroupId', 'minCarriers']
  const fieldsOf = (id: number): Fields =>
    id === 11
      ? { tagIds: [3], minCadd: 25 }
      : Object.fromEntries(
          Object.entries(ANY[id - 1].filterJson).filter(
            ([key]) => view === 'cohort' || !ofCase.includes(key)
          )
        )
  function together(ids: Iterable<number>): Fields {
    const all: Fields = {}
    for (const id of [...ids].sort((a, b) => a - b)) {
      for (const [key, value] of Object.entries(fieldsOf(id))) {
        const values = [all[key] ?? value, value]
        if (Array.isArray(value)) all[key] = [...new Set(values.flat())]
        else if (key.startsWith('max')) all[key] = Math.min(...(values as number[]))
        else if (key.startsWith('min')) all[key] = Math.max(...(values as number[]))
        else all[key] = value
      }
    }
    return all
  }
  const sorted = (state: Fields): Fields =>
    Object.fromEntries(
      Object.entries(state).map(([key, value]) => [
        key,
        Array.isArray(value) ? [...value].sort() : value
      ])
    )

  const isSame = (a: unknown, b: unknown): boolean =>
    JSON.stringify(sorted({ value: a })) === JSON.stringify(sorted({ value: b }))

  it.each(Array.from({ length: 60 }, (_, i) => i + 1))('sequence %i', async (start) => {
    let seed = start
    const pick = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
    pick(1)
    window.api.presets.list = vi.fn(async () => ANY) as never
    getForCase.mockResolvedValue({ id: 3, name: 'Smith' })
    const { filters, impact, actions, toggle } = await open(view)
    filters.value.analysisGroupId = view === 'case' ? 3 : null
    await flushPromises()

    const untouched: Fields = { ...filters.value }
    const byHand: Fields = {}
    const active = new Set<number>()
    const steps: string[] = []
    for (let step = 0; step < 12; step++) {
      if (pick(3) > 0) {
        const id = 1 + pick(ANY.length)
        steps.push(`preset ${id}`)
        const own = Object.keys(fieldsOf(id))
        // The scope is not cleared: the one from before the presets comes back.
        if (together(active).annotationScope === undefined) {
          untouched.annotationScope = byHand.annotationScope ?? untouched.annotationScope
          delete byHand.annotationScope
        }
        for (const key of own) delete byHand[key]
        if (!active.delete(id)) active.add(id)
        await toggle(id)
      } else {
        const [key, value] = EDITS[pick(EDITS.length)]
        steps.push(`${key} = ${JSON.stringify(value)}`)
        const before = { ...untouched, ...together(active), ...byHand }
        if (isSame(together(active)[key], value)) delete byHand[key]
        else if (!isSame(before[key], value)) {
          byHand[key] = value
          const applied = together(active)
          for (const id of [...active].filter((id) => fieldsOf(id)[key] !== undefined)) {
            active.delete(id)
            for (const other of Object.keys(fieldsOf(id)))
              if (!(other in byHand)) byHand[other] = applied[other]
          }
        }
        if (key === 'consequences') impact.value = [...(value as string[])]
        else Object.assign(filters.value, { [key]: value })
        await flushPromises()
      }
      const shown = ANY.map(({ id }) => id).filter((id) => actions.isPresetActive(id))
      expect(shown, steps.join('; ')).toEqual([...active].sort((a, b) => a - b))
      expect(sorted({ ...filters.value, consequences: impact.value }), steps.join('; ')).toEqual(
        sorted({ ...untouched, ...together(active), ...byHand })
      )
    }
  })
})

it('says that a preset which somebody else changed was not deleted', async () => {
  window.api.presets.delete = vi.fn(async (_id: number, expected: ExpectedValues) =>
    refusalOf(expected, { ...PRESETS[4], name: 'CADD 25' })
  ) as never
  const { actions } = await open('case')
  await actions.handleDeletePreset(PRESETS[4])
  expect(showSnack).toHaveBeenCalledWith(
    'Could not delete the preset: The preset was changed meanwhile, so it was not deleted. Check it and delete it again.',
    'error'
  )
})
