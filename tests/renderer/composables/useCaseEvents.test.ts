/** Web: what others change about a case is read again where it is shown, and forgotten elsewhere. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useQuery } from '@pinia/colada'
import { useCaseEvents } from '@renderer/composables/useCaseEvents'
import { useCaseComments } from '@renderer/composables/useCaseComments'
import { useCaseMetadata } from '@renderer/composables/useCaseMetadata'
import { phenotypeChange } from '@renderer/composables/phenotypeChanges'
import { caseBuildsQuery } from '@renderer/queries/cases'
import { EVENTS_RESYNC_DOM_EVENT } from '../../../src/shared/ipc/domains/jobs'
import type { CaseChangeEvent } from '../../../src/shared/types/case-events'
import { createMockApi, type MockApi } from '../../utils/mock-api'
import { withQueries, type QueryHost } from '../helpers/with-queries'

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

describe('case metadata is not written over what another user stored', () => {
  beforeEach(() => {
    api.caseMetadata.get = vi.fn(async (caseId: number) => ({ age: db.get(caseId)!.age }) as never)
    api.caseMetadata.upsert = vi.fn(
      async (caseId: number, patch: object) => ({ case_id: caseId, ...patch }) as never
    )
  })

  it('refuses an age that replaces one the user has not seen, and shows that one', async () => {
    host = withQueries(() => useCaseMetadata().showMetadata(() => 1))
    await later()
    db.set(1, { age: 35, hpo: [] })
    await expect(useCaseMetadata().updateAge(1, 31)).rejects.toThrow('changed meanwhile')
    expect(api.caseMetadata.upsert).not.toHaveBeenCalled()
    expect(shownAge(1)).toBe(35)
    await useCaseMetadata().updateAge(1, 31)
    expect(api.caseMetadata.upsert).toHaveBeenCalledWith(1, { age: 31 })
  })
})
