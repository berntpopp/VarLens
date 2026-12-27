/**
 * The optional expected values of a save: what a caller may name is what the
 * database compares. (`window-api-forwarding.test.ts` proves that the preload
 * passes them on.)
 */
import { describe, expect, it } from 'vitest'

import {
  expectedArgument,
  expectedByVariantArgument,
  splitExpectedArgument
} from '../../../src/main/ipc/expected-argument'
import { mayWrite, storedRecordOf } from '../../../src/main/storage/stored-record'
import type { StorageWriteTask } from '../../../src/main/storage/write-executor'
import {
  EXPECTED_VALUES_ARGS,
  type GuardedWrite
} from '../../../src/shared/api/schemas/expected-values'

const WRITES = (Object.keys(EXPECTED_VALUES_ARGS) as GuardedWrite[]).filter(
  (write) => !write.startsWith('annotations:') // compared by their repositories
)
const fieldsOf = (write: GuardedWrite): string[] =>
  Object.keys((EXPECTED_VALUES_ARGS[write].schema as unknown as { shape: object }).shape)

/** Parameters where `{}` does not do. */
const PARAMS: Partial<Record<GuardedWrite, unknown[]>> = {
  'case-metadata:setCohorts': [1, [5]],
  'case-metadata:assignHpoTerm': [1, 'HP:0000001', '', { key: true }],
  'case-metadata:removeHpoTerm': [1, 'HP:0000001'],
  'case-metrics:upsert': [1, 2, { numeric_value: 1, text_value: 'a', date_value: 'b' }],
  'case-metrics:delete': [1, 2],
  'tags:setVariantTags': [1, 2, [5]],
  'panels:setGenes': [1, [{ hgncId: 'HGNC:1', symbol: 'A' }]],
  'gene-lists:setGenes': [1, ['A']],
  'transcripts:switch': [1, 'NM_1'],
  'transcripts:insertAndSwitch': [1, { transcript_id: 'NM_1' }]
}

describe('expected values of a save', () => {
  it.each(WRITES)('%s compares every field that a caller may name', (write) => {
    const task = { type: write, params: PARAMS[write] ?? [1, {}, {}] }
    const record = storedRecordOf(task as unknown as StorageWriteTask)
    const expected = Object.fromEntries(fieldsOf(write).map((field) => [field, ['other']]))
    const row = { id: 1, filter_json: '{}' }

    expect(Object.keys(expected)).not.toHaveLength(0)
    let refusal: unknown
    try {
      mayWrite(record!, expected, { row, listRows: [] })
    } catch (error) {
      refusal = error
    }
    expect(refusal).toMatchObject({ details: { changed: Object.keys(expected) } })
  })

  it('are optional: null means the same as none, as a client may send it', () => {
    expect(expectedArgument('tags:update', undefined)).toBeUndefined()
    expect(expectedArgument('tags:update', null)).toBeUndefined()
    expect(expectedArgument('tags:update', { name: ['A'], color: undefined })).toMatchObject({
      name: ['A']
    })
    expect(splitExpectedArgument('tags:update', [1, { name: 'B' }, null])).toEqual({
      args: [1, { name: 'B' }],
      expected: undefined
    })
  })

  it('refuses a field that is not compared, and what is not a list of values', () => {
    for (const value of [{ colour: ['A'] }, { name: 'A' }, { name: [] }, 'A']) {
      expect(() => expectedArgument('tags:update', value)).toThrow()
    }
  })

  // `null` instead of `[null]`, "I saw nothing stored", must not pass as "compare nothing".
  it.each(WRITES)('%s refuses null for a field', (write) => {
    for (const field of fieldsOf(write)) {
      expect(() => expectedArgument(write as never, { [field]: null })).toThrow(field)
    }
  })

  it('annotations refuse null for a field, alone and in bulk', () => {
    const comment = { per_case_comment: null }
    expect(() => expectedArgument('annotations:upsertPerCase', comment)).toThrow('per_case_comment')
    expect(() => expectedByVariantArgument({ 7: comment })).toThrow('per_case_comment')
    expect(() => expectedByVariantArgument({ 7: null })).toThrow()
  })

  it('are taken out of the arguments of a web call', () => {
    expect(splitExpectedArgument('tags:update', [1, { name: 'B' }, { name: ['A'] }])).toEqual({
      args: [1, { name: 'B' }],
      expected: { name: ['A'] }
    })
  })
})
