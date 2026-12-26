/** Web: annotations and tags changed by others are announced, and what is shown is read again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, effectScope, type App } from 'vue'
import { PiniaColada, useQueryCache } from '@pinia/colada'
import { createPinia, setActivePinia } from 'pinia'
import {
  caseRow,
  globalRow,
  isCurrentRead,
  MAX_CACHED_ROWS,
  mustBeRead,
  nextClockTime,
  outdatedCount,
  outdateRows,
  resetAnnotationCache,
  storeRead
} from '@renderer/composables/annotation-cache'
import { useAnnotationEvents } from '@renderer/composables/useAnnotationEvents'
import { onTagsShown } from '@renderer/queries/tag-use'
import { writeVariantTags } from '@renderer/queries/tags'
import { followTranscripts } from '@renderer/queries/transcript-use'
import { queryKeys } from '@renderer/queries/keys'
import { EVENTS_RESYNC_DOM_EVENT } from '../../../src/shared/ipc/domains/jobs'
import type { AnnotationChangeEvent } from '../../../src/shared/types/annotation-events'
import type { Tag } from '../../../src/shared/types/database-entities'
import { AnnotationDatabase } from '../helpers/annotation-database'
import { installCapabilities } from '../helpers/capabilities'

const isWeb = vi.hoisted(() => ({ value: true }))
vi.mock('@renderer/utils/runtime-mode', () => ({ isWebRuntime: () => isWeb.value }))

const AT = { chr: '1', pos: 100, ref: 'A', alt: 'T' }
const ROWS = [
  caseRow(1, 11, AT),
  caseRow(1, 12, AT),
  caseRow(2, 11, AT),
  globalRow('GRCh38', AT)!,
  globalRow('GRCh37', AT)!
]
const HOT: Tag = { id: 1, name: 'Hot', color: '#f00', created_at: 0 } as Tag
const COLD: Tag = { id: 2, name: 'Cold', color: '#00f', created_at: 0 } as Tag

const listeners = new Set<(ev: AnnotationChangeEvent) => void>()
let app: App
let db: AnnotationDatabase
const tagsInDb = new Map<string, Tag[]>()
const getVariantTags = vi.fn()

const announce = (event: Partial<AnnotationChangeEvent>): void => {
  const whole = { caseId: null, variantId: null, kind: 'any', elsewhere: true, ...event } as const
  for (const listener of listeners) listener(whole)
}
const outdated = (): boolean[] => ROWS.map(mustBeRead)
const later = (): Promise<unknown> => vi.advanceTimersByTimeAsync(1000)
const cachedTags = (caseId: number, variantId: number): string[] | undefined =>
  useQueryCache()
    .getQueryData<Tag[]>(queryKeys.variantTags(caseId, variantId))
    ?.map((t) => t.name)

function start(): void {
  app = createApp({
    setup() {
      useAnnotationEvents()
      return () => null
    }
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  app.use(pinia).use(PiniaColada)
  installCapabilities()
  app.mount(document.createElement('div'))
}

beforeEach(() => {
  vi.useFakeTimers()
  isWeb.value = true
  resetAnnotationCache()
  tagsInDb.clear()
  db = new AnnotationDatabase()
  getVariantTags.mockReset()
  getVariantTags.mockImplementation(
    async (caseId: number, variantId: number) => tagsInDb.get(`${caseId}:${variantId}`) ?? []
  )
  Object.assign(db.api, {
    variants: {
      onAnnotationChanged: (listener: (ev: AnnotationChangeEvent) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    tags: { ...db.api.tags, list: vi.fn(async () => [HOT, COLD]), getVariantTags }
  })
  for (const row of ROWS) storeRead(row, null, 0)
  start()
})
afterEach(() => {
  app.unmount()
  expect(listeners.size).toBe(0)
  vi.useRealTimers()
})

describe('annotations', () => {
  it.each<[string, Partial<AnnotationChangeEvent>, boolean[]]>([
    ['one row', { caseId: 1, variantId: 11, kind: 'acmg' }, [true, false, false, false, false]],
    ['a bulk change', { caseId: 1, kind: 'star' }, [true, true, false, false, false]],
    [
      'a global one, of its build',
      { kind: 'comment', global: { ...AT, genomeBuild: 'GRCh38' } },
      [false, false, false, true, false]
    ],
    ['anything', {}, [true, true, true, true, true]],
    ['a tag', { caseId: 1, variantId: 11, kind: 'tag' }, [false, false, false, false, false]]
  ])('only what changed is out of date: %s', (_name, event, expected) => {
    announce(event)
    expect(outdated()).toEqual(expected)
  })

  it('all of them are after a lost connection', () => {
    window.dispatchEvent(new Event(EVENTS_RESYNC_DOM_EVENT))
    expect(outdated()).not.toContain(false)
  })

  it('what this tab saved itself is not read again', async () => {
    const before = outdatedCount.value
    announce({ caseId: 1, variantId: 11, kind: 'acmg', elsewhere: false })
    await later()
    expect(outdated()).not.toContain(true)
    expect(outdatedCount.value).toBe(before)
  })

  it('a burst makes the views load once', async () => {
    const before = outdatedCount.value
    for (let i = 0; i < 500; i++) announce({ caseId: 1, variantId: i, kind: 'star' })
    expect(outdatedCount.value).toBe(before)
    await later()
    expect(outdatedCount.value).toBe(before + 1)
  })

  it('a read under way counts, unless this very row was changed', () => {
    const startedAt = nextClockTime()
    announce({ caseId: 1, variantId: 11, kind: 'star' })
    expect(ROWS.map((row) => isCurrentRead(row, startedAt))).toEqual([
      false,
      true,
      true,
      true,
      true
    ])
  })

  it('no change is forgotten, however many there were', () => {
    const startedAt = nextClockTime()
    outdateRows({ caseId: 1, variantId: 11 })
    for (let i = 0; i <= MAX_CACHED_ROWS; i++) outdateRows({ caseId: 9, variantId: i })
    expect(isCurrentRead(ROWS[0], startedAt)).toBe(false)
  })
})

describe('tags', () => {
  const shows = (caseId: number, ...variantIds: number[]): void =>
    effectScope().run(() =>
      onTagsShown((ofCase, variantId) => ofCase === caseId && variantIds.includes(variantId))
    )

  it('are read for a row on screen, and for no other', async () => {
    shows(1, 11)
    useQueryCache().setQueryData(queryKeys.variantTags(1, 12), [COLD])
    tagsInDb.set('1:11', [HOT])
    for (const variantId of [11, 11, 12, 13]) announce({ caseId: 1, variantId, kind: 'tag' })
    await later()
    expect(getVariantTags.mock.calls).toEqual([[1, 11]])
    expect(cachedTags(1, 11)).toEqual(['Hot'])
    // Forgotten: the tags that come with its page count again.
    expect(cachedTags(1, 12)).toBeUndefined()
  })

  it('a click that is not saved yet is not taken back by an older read', async () => {
    shows(1, 11)
    tagsInDb.set('1:11', [COLD])
    let answer!: () => void
    const saved = writeVariantTags({ caseId: 1, variantId: 11 }, [COLD, HOT], async () => {
      await new Promise<void>((resolve) => (answer = resolve))
      tagsInDb.set('1:11', [COLD, HOT])
    })
    announce({ caseId: 1, variantId: 11, kind: 'tag' })
    await later()
    expect(getVariantTags).not.toHaveBeenCalled()
    expect(cachedTags(1, 11)).toEqual(['Cold', 'Hot'])
    answer()
    await saved
    await later()
    expect(getVariantTags).toHaveBeenCalled()
    expect(cachedTags(1, 11)).toEqual(['Cold', 'Hot'])
  })

  it('a renamed tag is read again', async () => {
    const list = vi.mocked(db.api.tags.list)
    await useQueryCache().fetch(
      useQueryCache().ensure({ key: queryKeys.tags(), query: () => list() as never })
    )
    const invalidated = vi.spyOn(useQueryCache(), 'invalidateQueries')
    announce({ kind: 'tag-list' })
    await later()
    expect(invalidated).toHaveBeenCalledWith({ key: queryKeys.tags() })
  })
})

describe('transcripts', () => {
  const entry = (id: string, selected: number) => ({
    transcript_id: id,
    is_selected: selected,
    gene_symbol: `G-${id}`,
    consequence: 'LOW',
    func: 'synonymous_variant'
  })
  const list = vi.fn()
  const show = vi.fn()
  let scope: ReturnType<typeof effectScope>
  beforeEach(() => {
    list.mockReset().mockResolvedValue([entry('NM_1', 0), entry('NM_2', 1)])
    show.mockReset()
    Object.assign(db.api, { transcripts: { list } })
    scope = effectScope()
    scope.run(() => followTranscripts({ isShown: (id) => id === 11, show }))
  })
  afterEach(() => scope.stop())

  it('a switch is read once for the variant on screen, and for no other', async () => {
    for (const variantId of [11, 11, 12]) announce({ caseId: 1, variantId, kind: 'transcript' })
    await later()
    expect(list.mock.calls).toEqual([[11]])
    expect(show).toHaveBeenCalledExactlyOnceWith(
      11,
      expect.objectContaining({ transcript: 'NM_2', gene_symbol: 'G-NM_2', consequence: 'LOW' })
    )
    expect(outdated()).not.toContain(true)
  })

  it('one of this tab is not read again', async () => {
    announce({ caseId: 1, variantId: 11, kind: 'transcript', elsewhere: false })
    await later()
    expect(list).not.toHaveBeenCalled()
  })
})

it('the desktop app, which gets no such events, does not subscribe', () => {
  app.unmount()
  isWeb.value = false
  start()
  expect(listeners.size).toBe(0)
})
