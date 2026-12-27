/** Web: what others change about a case is read again where it is shown, and forgotten elsewhere. */
import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import { hpoTermStatus } from '../../../src/shared/utils/hpo-term-flags'
import { refusalOf } from '../helpers/guarded-save'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useQuery } from '@pinia/colada'
import { useCaseEvents } from '@renderer/composables/useCaseEvents'
import { useCaseComments } from '@renderer/composables/useCaseComments'
import { useCaseMetadata } from '@renderer/composables/useCaseMetadata'
import { phenotypeChange } from '@renderer/composables/phenotypeChanges'
import {
  resetAnalysisGroupsState,
  useAnalysisGroups
} from '@renderer/composables/useAnalysisGroups'
import {
  resetActivePresets,
  useFilterPresetStore
} from '@renderer/composables/useFilterPresetStore'
import { _resetPanelManagerState, usePanelManager } from '@renderer/composables/usePanelManager'
import { caseDataInfoQuery } from '@renderer/queries/case-data-info'
import { caseBuildsQuery } from '@renderer/queries/cases'
import { EVENTS_RESYNC_DOM_EVENT } from '../../../src/shared/ipc/domains/jobs'
import type { CaseChangeEvent } from '../../../src/shared/types/case-events'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { withQueries, type QueryHost } from '../helpers/with-queries'
import { letPass } from '../helpers/read-pause'

const isWeb = vi.hoisted(() => ({ value: true }))
vi.mock('@renderer/utils/runtime-mode', () => ({ isWebRuntime: () => isWeb.value }))

interface Row {
  age: number
  hpo: string[]
}
let api: MockApi
let db: Map<number, Row>
let listeners: Set<(event: CaseChangeEvent) => void>
let host: QueryHost<unknown> | undefined

const announce = (event: CaseChangeEvent): void =>
  listeners.forEach((listener) => listener({ elsewhere: true, ...event }))
const later = (): Promise<unknown> => vi.advanceTimersByTimeAsync(1000)
const shownAge = (caseId: number) => useCaseMetadata().getMetadata(caseId)?.metadata?.age
const reads = () => api.caseMetadata.getFullMetadata.mock.calls.map(([id]) => id)

beforeEach(() => {
  vi.useFakeTimers()
  isWeb.value = true
  listeners = new Set()
  db = new Map([1, 2].map((id) => [id, { age: 30, hpo: [] }]))
  api = createMockApi()
  window.api = api as unknown as typeof window.api
  api.caseMetadata.onChanged = vi.fn((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  })
  api.caseMetadata.listCohorts = vi.fn(async () => [])
  api.caseMetadata.getFullMetadata = vi.fn(
    async (caseId: number) =>
      ({
        metadata: { case_id: caseId, age: db.get(caseId)!.age },
        cohorts: [],
        hpoTerms: db.get(caseId)!.hpo.map((hpo_id) => ({ hpo_id }))
      }) as never
  )
  phenotypeChange.value = null
})
afterEach(() => {
  host?.unmount()
  useCaseMetadata().clearCache()
  vi.useRealTimers()
})

describe('case metadata changed elsewhere', () => {
  it('is read again where it is shown, and never shown old when a case is reopened', async () => {
    const shown = ref(1)
    host = withQueries(() => {
      useCaseEvents()
      useCaseMetadata().showMetadata(() => shown.value)
    })
    await later()
    shown.value = 2
    await later()
    db.set(1, { age: 31, hpo: [] })
    db.set(2, { age: 32, hpo: [] })
    announce({ caseId: 1, kind: 'metadata' })
    announce({ caseId: 2, kind: 'metadata' })
    announce({ caseId: 2, kind: 'metadata' })
    await later()
    expect(shownAge(2)).toBe(32)
    expect(shownAge(1)).toBeUndefined()
    expect(reads()).toEqual([1, 2, 2]) // one read for both events; none for the hidden case

    shown.value = 1
    await later()
    expect(shownAge(1)).toBe(31)
  })

  it('shows no loader and keeps what is shown while it is read again', async () => {
    host = withQueries(() => {
      useCaseEvents()
      useCaseMetadata().showMetadata(() => 1)
    })
    await later()
    let answer!: (value: unknown) => void
    api.caseMetadata.getFullMetadata.mockReturnValueOnce(
      new Promise((resolve) => (answer = resolve)) as never
    )
    announce({ caseId: 1, kind: 'hpo' })
    await later()
    expect(useCaseMetadata().isLoading(1)).toBe(false)
    expect(shownAge(1)).toBe(30)
    answer({ metadata: { age: 33 }, cohorts: [], hpoTerms: [] })
    await later()
    expect(shownAge(1)).toBe(33)
  })

  it('reads everything that is shown after events were missed', async () => {
    host = withQueries(() => {
      useCaseEvents()
      useCaseMetadata().showMetadata(() => 1)
    })
    await later()
    db.set(1, { age: 40, hpo: [] })
    window.dispatchEvent(new Event(EVENTS_RESYNC_DOM_EVENT))
    await later()
    expect(shownAge(1)).toBe(40)
  })

  it('ignores the own changes of this tab, and everything on the desktop', async () => {
    const start = () =>
      withQueries(() => {
        useCaseEvents()
        useCaseMetadata().showMetadata(() => 1)
      })
    host = start()
    await later()
    announce({ caseId: 1, kind: 'metadata', elsewhere: false })
    await later()
    expect(reads()).toEqual([1])
    host.unmount()
    isWeb.value = false
    host = start()
    announce({ caseId: 1, kind: 'metadata' })
    await later()
    expect(reads()).toEqual([1])
  })

  it('tells the scores that HPO terms or the sex changed elsewhere', async () => {
    host = withQueries(() => useCaseEvents())
    announce({ caseId: 1, kind: 'hpo' })
    await later()
    expect(phenotypeChange.value).toEqual({ caseId: 1, input: 'hpo', elsewhere: true })
    announce({ caseId: 1, kind: 'sex' })
    await later()
    expect(phenotypeChange.value).toEqual({ caseId: 1, input: 'sex', elsewhere: true })
  })

  it('reads the comments of the open case again and forgets those of another', async () => {
    const contents = new Map([
      [1, 'one'],
      [2, 'two']
    ])
    api.caseComments.list = vi.fn(
      async (caseId: number) => [{ id: caseId, content: contents.get(caseId) }] as never
    )
    const shown = ref(2)
    host = withQueries(() => {
      useCaseEvents()
      return useCaseComments(shown)
    })
    await later()
    shown.value = 1
    await later()
    contents.set(1, 'new one')
    api.caseComments.list.mockClear()
    announce({ caseId: 1, kind: 'comments' })
    announce({ caseId: 2, kind: 'comments' })
    await later()
    const { comments } = host.result as ReturnType<typeof useCaseComments>
    expect(comments.value.map((c) => c.content)).toEqual(['new one'])
    expect(api.caseComments.list.mock.calls).toEqual([[1]])

    contents.set(2, 'new two')
    shown.value = 2
    await later()
    expect(comments.value.map((c) => c.content)).toEqual(['new two'])
  })

  it('knows the genome build of a case that somebody else imported', async () => {
    const cases = [{ id: 1, genome_build: 'GRCh38' }]
    api.cases.list = vi.fn(async () => [...cases] as never)
    host = withQueries(() => {
      useCaseEvents()
      return useQuery(caseBuildsQuery)
    })
    await later()
    cases.push({ id: 2, genome_build: 'GRCh37' })
    vi.mocked(api.cohort.onSummaryRebuilt).mock.calls[0][0]({ is_stale: false })
    await later()
    const { data } = host.result as { data: { value: Map<number, string> } }
    expect(data.value.get(2)).toBe('GRCh37')
  })
})

describe('definitions that cases share, changed elsewhere', () => {
  const named = (id: number, name: string) => ({ id, name }) as never

  afterEach(() => {
    _resetPanelManagerState()
    resetAnalysisGroupsState()
    resetActivePresets()
  })

  it('reads panels, families and presets again, one time for many changes', async () => {
    api.panels.list = vi.fn(async () => [named(1, 'Cardio')])
    api.analysisGroups.list = vi.fn(async () => [named(1, 'Trio')])
    api.presets.list = vi.fn(async () => [named(1, 'Rare')])
    host = withQueries(() => {
      useCaseEvents()
      const [panels, families, presets] = [
        usePanelManager(),
        useAnalysisGroups(),
        useFilterPresetStore()
      ]
      void panels.loadPanels()
      void families.loadGroups()
      return () => [panels.panels.value, families.groups.value, presets.presets.value]
    })
    await later()
    api.panels.list = vi.fn(async () => [named(1, 'Heart')])
    api.analysisGroups.list = vi.fn(async () => [named(1, 'Quartet')])
    api.presets.list = vi.fn(async () => [named(1, 'Very rare')])
    for (const kind of ['panels', 'families', 'presets'] as const) {
      for (const id of [1, 2, 3]) announce({ caseId: null, kind, id })
    }
    await later()
    const shown = (host.result as () => Array<Array<{ name: string }>>)()
    expect(shown.map((list) => list[0].name)).toEqual(['Heart', 'Quartet', 'Very rare'])
    for (const { list } of [api.panels, api.analysisGroups, api.presets]) {
      expect(list).toHaveBeenCalledOnce()
    }
  })

  it('reads the families again when a case was imported: a parent may be complete now', async () => {
    api.analysisGroups.list = vi.fn(async () => [named(1, 'Trio')])
    host = withQueries(() => {
      useCaseEvents()
      void useAnalysisGroups().loadGroups()
    })
    await later()
    api.analysisGroups.list = vi.fn(async () => [named(1, 'Trio')])
    announce({ caseId: 2, kind: 'stored' })
    await later()
    expect(api.analysisGroups.list).toHaveBeenCalledOnce()
  })

  it('does not read a list that this tab never loaded', async () => {
    host = withQueries(() => useCaseEvents())
    for (const kind of ['panels', 'families', 'presets'] as const) announce({ caseId: null, kind })
    await later()
    for (const { list } of [api.panels, api.analysisGroups, api.presets]) {
      expect(list).not.toHaveBeenCalled()
    }
  })

  it.each(['gene-lists', 'region-files'] as const)(
    'offers the new %s in an open case',
    async (kind) => {
      const none = vi.fn(async () => null) as never
      Object.assign(api.caseMetadata, {
        getDataInfo: none,
        listExternalIds: none,
        distinctPlatforms: none,
        distinctExternalIdTypes: none
      })
      host = withQueries(() => {
        useCaseEvents()
        return useQuery(() => caseDataInfoQuery(1))
      })
      await later()
      api.geneLists.list = vi.fn(async () => [named(4, 'New list')])
      announce({ caseId: null, kind, id: 4 })
      await later()
      const { data } = host.result as { data: { value: { geneLists: unknown[] } } }
      expect(data.value.geneLists).toEqual([{ id: 4, name: 'New list' }])
    }
  )

  it('a preset that says something else now, or is gone, is no longer active', async () => {
    const preset = (id: number, maxGnomadAf: number) =>
      ({ id, name: `P${id}`, isVisible: true, filterJson: { maxGnomadAf } }) as never
    api.presets.list = vi.fn(async () => [preset(1, 0.1), preset(2, 0.1), preset(3, 0.1)])
    host = withQueries(() => {
      useCaseEvents()
      return useFilterPresetStore('case')
    })
    await later()
    const { activePresetIds } = host.result as ReturnType<typeof useFilterPresetStore>
    activePresetIds.value = new Set([1, 2, 3])
    api.presets.list = vi.fn(async () => [preset(1, 0.1), preset(2, 0.5)])
    announce({ caseId: null, kind: 'presets', id: 2 })
    await later()
    expect([...activePresetIds.value]).toEqual([1])
  })
})

describe('case metadata is not written over what another user stored', () => {
  beforeEach(() => {
    api.caseMetadata.upsert = vi.fn(
      async (caseId: number, patch: object, expected?: ExpectedValues) =>
        (refusalOf(expected, { age: db.get(caseId)!.age }, patch) ??
          Object.assign(db.get(caseId)!, patch, { case_id: caseId })) as never
    )
  })

  it('refuses an age that replaces one the user has not seen, and shows that one', async () => {
    host = withQueries(() => useCaseMetadata().showMetadata(() => 1))
    await later()
    db.set(1, { age: 35, hpo: [] })
    await expect(useCaseMetadata().updateAge(1, 31)).rejects.toThrow('changed meanwhile')
    expect(db.get(1)!.age).toBe(35)
    expect(shownAge(1)).toBe(35)
    letPass(2000)
    await useCaseMetadata().updateAge(1, 31)
    expect(db.get(1)!.age).toBe(31)
  })

  describe('at the click, while the read for an event is still under way', () => {
    const group = (id: number) => ({ id, name: `G${id}` })
    interface Stored {
      metadata: object
      cohorts: Array<{ id: number }>
      hpoTerms: Array<{ hpo_id: string; excluded: boolean; key: boolean }>
    }
    const term = (excluded: boolean) => ({ hpo_id: 'HP:1', hpo_label: 'x', excluded, key: false })
    let stored: Stored
    let finishRead: () => void

    beforeEach(async () => {
      stored = {
        metadata: { case_id: 1, affected_status: 'unknown', sex: 'unknown', age: 30 },
        cohorts: [group(1)],
        hpoTerms: [term(false)]
      }
      api.caseMetadata.listCohorts = vi.fn(async () => [1, 2, 3].map(group) as never)
      api.caseMetadata.upsert = vi.fn(
        async (_id: number, patch: object, expected?: ExpectedValues) => {
          const refusal = refusalOf(expected, stored.metadata, patch)
          if (refusal === null) stored.metadata = { ...stored.metadata, ...patch }
          return (refusal ?? stored.metadata) as never
        }
      )
      const changeTerm = async (expected?: ExpectedValues) => {
        const status = hpoTermStatus(stored.hpoTerms[0])
        return (refusalOf(expected, { status }) ?? (stored.hpoTerms = [])) as never
      }
      api.caseMetadata.assignHpoTerm = vi.fn(async (...args) => changeTerm(args[4]))
      api.caseMetadata.removeHpoTerm = vi.fn(async (...args) => changeTerm(args[2]))
      api.caseMetadata.getFullMetadata = vi.fn(async () => ({ ...stored }) as never)
      host = withQueries(() => {
        useCaseEvents()
        useCaseMetadata().showMetadata(() => 1)
        void useCaseMetadata().loadCohortGroups()
      })
      await later()
    })

    /** Another user's change; its read hangs until `finishRead`. */
    async function changeElsewhere(change: Partial<Stored>): Promise<void> {
      Object.assign(stored, change)
      const answer = { ...stored }
      api.caseMetadata.getFullMetadata.mockImplementationOnce(
        () => new Promise((resolve) => (finishRead = () => resolve(answer as never)))
      )
      announce({ caseId: 1, kind: 'metadata' })
      await later()
    }

    it.each([
      ['affected_status', 'affected', () => useCaseMetadata().updateStatus(1, 'unaffected')],
      ['sex', 'female', () => useCaseMetadata().updateSex(1, 'male')],
      ['age', 35, () => useCaseMetadata().updateAge(1, 31)]
    ])('%s: the value that the read brings counts as unseen', async (field, theirs, click) => {
      await changeElsewhere({ metadata: { ...stored.metadata, [field]: theirs } })
      const write = expect(click()).rejects.toThrow('changed meanwhile')
      finishRead()
      await write
      expect(stored.metadata).toMatchObject({ [field]: theirs })
      expect(useCaseMetadata().getMetadata(1)?.metadata).toMatchObject({ [field]: theirs })
    })

    it('a group that the read brings is not removed', async () => {
      await changeElsewhere({ cohorts: [group(1), group(2)] })
      const write = useCaseMetadata().setCaseCohorts(1, [1, 3])
      finishRead()
      await write
      expect(api.caseMetadata.assignCohort.mock.calls).toEqual([[1, 3]])
      expect(api.caseMetadata.removeCohort).not.toHaveBeenCalled()
      expect(
        useCaseMetadata()
          .getMetadata(1)
          ?.cohorts.map((c) => c.id)
      ).toEqual([1, 2, 3])
    })

    it.each([
      [
        'given another status',
        () => useCaseMetadata().assignHpoTerm(1, 'HP:1', 'x', { key: true })
      ],
      ['removed', () => useCaseMetadata().removeHpoTerm(1, 'HP:1')]
    ])('an HPO term that was excluded meanwhile is not %s', async (_name, click) => {
      await changeElsewhere({ hpoTerms: [term(true)] })
      const write = expect(click()).rejects.toThrow('changed meanwhile')
      finishRead()
      await write
      expect(stored.hpoTerms).toEqual([term(true)])
      expect(useCaseMetadata().getMetadata(1)?.hpoTerms).toEqual([term(true)])
    })

    it('several clicks in a row are all saved: own values are seen', async () => {
      const { updateStatus } = useCaseMetadata()
      await Promise.all([
        updateStatus(1, 'affected'),
        updateStatus(1, 'unaffected'),
        updateStatus(1, 'affected')
      ])
      expect(stored.metadata).toMatchObject({ affected_status: 'affected' })
      expect(api.caseMetadata.upsert).toHaveBeenCalledTimes(3)
    })
  })
})
