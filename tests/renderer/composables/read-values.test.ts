/**
 * Another user's change that a live update shows just before a click cannot
 * have been read: the click must not replace or delete it. The user's own
 * changes count at once, so that quick actions in a row work.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createApp, ref } from 'vue'

import { _resetAnnotationsForTesting } from '@renderer/composables/useAnnotations'
import { caseRow, globalRow } from '@renderer/composables/annotation-cache'
import { AppStateKey, createAppState } from '@renderer/composables/useAppState'
import { createReadValue } from '@renderer/composables/read-values'
import { useAcmgUndo } from '@renderer/composables/useAcmgUndo'
import { useCaseComments } from '@renderer/composables/useCaseComments'
import { useCaseMetadata } from '@renderer/composables/useCaseMetadata'
import { useCaseMetrics } from '@renderer/composables/useCaseMetrics'
import { useTranscripts } from '@renderer/composables/useTranscripts'
import { invalidateServerData } from '@renderer/queries/invalidation'
import type { ExpectedValues } from '../../../src/shared/types/expected-values'
import { AnnotationDatabase, cacheAnnotation } from '../helpers/annotation-database'
import { refusalOf } from '../helpers/guarded-save'
import { letPass } from '../helpers/read-pause'
import { withQueries } from '../helpers/with-queries'

vi.mock('../../../src/renderer/src/services/LogService', () => ({
  logService: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}))

let host: { unmount: () => void } | undefined
beforeEach(() => _resetAnnotationsForTesting())
afterEach(() => {
  host?.unmount()
  useCaseMetadata().clearCache()
})

describe('what can have been read of a value', () => {
  it('is the newest one that was shown for long enough', () => {
    const value = createReadValue<string>()
    value.show('first')
    expect(value.read()).toBe('first')
    value.show('second')
    letPass(400)
    value.show('third')
    expect(value.read()).toBe('first')
    letPass(400)
    expect(value.read()).toBe('second')
    letPass(400)
    expect(value.read()).toBe('third')
  })

  it("holds the user's own change at once, but not what others changed beside it", () => {
    const value = createReadValue<{ mine: string; theirs: string }>()
    value.show({ mine: 'a', theirs: 'a' })
    value.show({ mine: 'a', theirs: 'b' })
    value.own((shown) => ({ ...shown, mine: 'b' }))
    value.show({ mine: 'b', theirs: 'c' })
    expect(value.read()).toEqual({ mine: 'b', theirs: 'a' })
  })
})

interface Place {
  stored: () => unknown
  /** The value is stored by somebody else, and shown here. */
  other: (value: string) => Promise<unknown>
  /** The user saves this. */
  own: (value: string) => Promise<unknown>
  /** The click; what it leaves stored is the last element. */
  act: () => Promise<unknown>
  acted: unknown
}

const AT = { chr: '1', pos: 5, ref: 'A', alt: 'G' }
const LOCUS = ['1', 5, 'A', 'G'] as const
const NAMES = { a: 'Pathogenic', b: 'Likely pathogenic' } as Record<string, never>

function acmgClass(isGlobal: boolean): () => Promise<Place> {
  return async () => {
    const db = new AnnotationDatabase()
    const app = createApp({ render: () => null })
    app.provide(AppStateKey, createAppState())
    const acmg = app.runWithContext(() => useAcmgUndo({ genomeBuild: ref('GRCh38') }))
    const row = isGlobal ? globalRow('GRCh38', AT)! : caseRow(1, 42, AT)
    const inDb = () => (isGlobal ? db.globalAnnotation('GRCh38', AT) : db.caseAnnotation(1, 42))
    const pick = (name: never) =>
      isGlobal
        ? acmg.setGlobalAcmgClassification(...LOCUS, name)
        : acmg.setAcmgClassification(1, 42, ...LOCUS, name)
    cacheAnnotation(row, null)
    return {
      stored: () => inDb()?.acmg_classification ?? null,
      other: async (value) => {
        const change = { acmg_classification: NAMES[value] }
        if (isGlobal) db.seedGlobal('GRCh38', AT, change)
        else db.seedCase(1, 42, change)
        cacheAnnotation(row, inDb())
      },
      own: (value) => pick(NAMES[value]),
      act: () => pick('Benign' as never),
      acted: 'Benign'
    }
  }
}

/** One record in a query's list; `null` once it is deleted. */
function record<T extends object>(first: T, valueOf: (row: T) => unknown) {
  let row: T | null = first
  return {
    list: async () => (row === null ? [] : [row]),
    set: (next: Partial<T>) => (row = { ...first, ...next }),
    stored: () => (row === null ? null : valueOf(row)),
    remove: (expected: ExpectedValues) => {
      const refusal = refusalOf(expected, row)
      if (refusal === null) row = null
      return refusal ?? undefined
    }
  }
}
const showAgain = (): Promise<void> => invalidateServerData('data-changed')

async function metric(): Promise<Place> {
  const none = { numeric_value: null, date_value: null }
  const db = record({ metric_id: 7, text_value: 'first', ...none }, (row) => row.text_value)
  window.api = {
    caseMetrics: {
      listDefinitions: async () => [],
      listForCase: db.list,
      upsert: async (_case: number, _metric: number, value: object) => db.set(value),
      delete: async (_case: number, _metric: number, expected: ExpectedValues) =>
        db.remove(expected)
    }
  } as never
  const mounted = withQueries(() => useCaseMetrics(1))
  host = mounted
  const { upsertMetric, deleteMetric, metrics } = mounted.result
  await flushPromises()
  return {
    stored: db.stored,
    other: async (value) => {
      db.set({ text_value: value })
      await showAgain()
    },
    own: (value) => upsertMetric(7, { text_value: value }, metrics.value[0]),
    act: () => deleteMetric(metrics.value[0]),
    acted: null
  }
}

async function comment(): Promise<Place> {
  const db = record({ id: 7, content: 'first' }, (row) => row.content)
  window.api = {
    caseComments: {
      list: db.list,
      update: async (_id: number, content: string) => db.set({ content }),
      delete: async (_id: number, expected: ExpectedValues) => db.remove(expected)
    }
  } as never
  const mounted = withQueries(() => useCaseComments(1))
  host = mounted
  const { updateComment, deleteComment, comments } = mounted.result
  await flushPromises()
  return {
    stored: db.stored,
    other: async (value) => {
      db.set({ content: value })
      await showAgain()
    },
    own: (value) => updateComment(7, value, new Set(['first'])),
    act: () => deleteComment(comments.value[0]),
    acted: null
  }
}

async function transcript(): Promise<Place> {
  let selected = 'first'
  window.api = {
    transcripts: {
      list: async () =>
        ['first', 'a', 'b', 'mine'].map((id) => ({
          transcript_id: id,
          is_selected: id === selected ? 1 : 0
        })),
      switch: async (_id: number, next: string, expected: ExpectedValues) => {
        const refusal = refusalOf(expected, { transcript: selected }, { transcript: next })
        if (refusal === null) selected = next
        return refusal ?? undefined
      }
    }
  } as never
  const mounted = withQueries(() => useTranscripts(ref(10)))
  host = mounted
  await flushPromises()
  return {
    stored: () => selected,
    other: async (value) => {
      selected = value
      await showAgain()
    },
    own: mounted.result.switchTranscript,
    act: () => mounted.result.switchTranscript('mine'),
    acted: 'mine'
  }
}

const caseMetadata = (isTerm: boolean) => async (): Promise<Place> => {
  const metadata = { case_id: 1, sex: 'unknown' }
  const flagsOf = { a: { excluded: true, key: false }, b: { excluded: false, key: true } }
  const term = { hpo_id: 'HP:1', hpo_label: 'x', excluded: false, key: false }
  let terms = [term]
  const statusOf = ({ excluded, key }: typeof term): string =>
    excluded ? 'excluded' : key ? 'key' : 'present'
  const status = () => ({ status: terms.length === 0 ? null : statusOf(terms[0]) })
  const sexOf = { a: 'female', b: 'other' } as Record<string, never>
  window.api = {
    caseMetadata: {
      getFullMetadata: async () => ({ metadata: { ...metadata }, cohorts: [], hpoTerms: terms }),
      upsert: async (_id: number, updates: object, expected: ExpectedValues) =>
        refusalOf(expected, metadata, updates) ?? { ...Object.assign(metadata, updates) },
      assignHpoTerm: async (_id: number, _term: string, _label: string, flags: object) =>
        (terms = [{ ...term, ...flags }])[0],
      removeHpoTerm: async (_id: number, _term: string, expected: ExpectedValues) => {
        const refusal = refusalOf(expected, status(), { status: null })
        if (refusal === null) terms = []
        return refusal ?? undefined
      }
    }
  } as never
  const cache = useCaseMetadata()
  host = withQueries(() => cache.showMetadata(() => 1))
  await flushPromises()
  return {
    stored: () => (isTerm ? status().status : metadata.sex),
    other: async (value) => {
      if (isTerm) terms = [{ ...term, ...flagsOf[value as 'a'] }]
      else metadata.sex = sexOf[value]
      cache.readChangedMetadata(1)
      await flushPromises()
    },
    own: (value) =>
      isTerm
        ? cache.assignHpoTerm(1, 'HP:1', 'x', flagsOf[value as 'a'])
        : cache.updateSex(1, sexOf[value]),
    act: () => (isTerm ? cache.removeHpoTerm(1, 'HP:1') : cache.updateSex(1, 'male')),
    acted: isTerm ? null : 'male'
  }
}

describe.each<[string, () => Promise<Place>]>([
  ['an ACMG class of the case', acmgClass(false)],
  ['an ACMG class for all cases', acmgClass(true)],
  ['deleting a metric', metric],
  ['deleting a case comment', comment],
  ['choosing a transcript', transcript],
  ['the sex of a case', caseMetadata(false)],
  ['removing an HPO term by keyboard', caseMetadata(true)]
])('%s', (_, open) => {
  it("replaces another user's change only when it could be read before the click", async () => {
    const { stored, other, act, acted } = await open()
    letPass(5000)
    await other('a')
    const theirs = stored()
    letPass(50)
    await Promise.resolve(act()).catch(() => undefined)
    expect(stored()).toBe(theirs)

    letPass(2000)
    await act()
    expect(stored()).toBe(acted)
  })

  it('is accepted at once after a save of the same user', async () => {
    const { stored, own, act, acted } = await open()
    letPass(5000)
    await own('b')
    await act()
    expect(stored()).toBe(acted)
  })
})
