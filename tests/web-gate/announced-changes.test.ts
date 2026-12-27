/**
 * Every method that writes tells the other users where to read again, or has a
 * reason written here why it does not. A new method in the security map without
 * either fails this test.
 */
import { afterEach, describe, expect, test, vi } from 'vitest'

import { ANNOTATION_CHANGES, announcingChange } from '../../src/web/server/annotation-events'
import { CASE_CHANGES } from '../../src/web/server/case-events'
import { DISPATCHER_SECURITY_MAP } from '../../src/web/server/security/operation-security-map'

const ACCOUNT = 'Accounts and sessions are not shown to others; a lost right ends the stream.'
const DELETION = 'Its job announces each case (stored) and ends with cohort:summaryRebuilt.'
const IMPORT = 'Each case is announced (stored) once it is complete, then cohort:summaryRebuilt.'
const OWN_RUN =
  'Concerns only a run or an upload of the caller; what it stored is announced by the run.'
const CACHE = 'Empties a cache of public reference data; what is shown stays right.'

const NOT_ANNOUNCED: Record<string, string> = {
  'auth:login': ACCOUNT,
  'auth:logout': ACCOUNT,
  'auth:changePassword': ACCOUNT,
  'auth:createUser': ACCOUNT,
  'auth:setRole': ACCOUNT,
  'auth:deactivateUser': ACCOUNT,
  'auth:reactivateUser': ACCOUNT,
  'auth:resetPassword': ACCOUNT,
  'cases:delete': DELETION,
  'cases:startDelete': DELETION,
  'cases:deleteBatch': DELETION,
  'cases:deleteAll': DELETION,
  'import:start': IMPORT,
  'import:startMultiFile': IMPORT,
  'batch-import:start': IMPORT,
  'import:cancel': OWN_RUN,
  'batch-import:cancel': OWN_RUN,
  'batch-import:extractZip': OWN_RUN,
  'batch-import:cleanupZipTemp': OWN_RUN,
  'jobs:cancel': OWN_RUN,
  'cohort:runAssociation': 'Computes a result for the caller; no stored data changes.',
  'cohort:cancelAssociation': 'Ends an analysis of the caller; no stored data changes.',
  'vep:cancel': 'Ends a lookup of the caller; no stored data changes.',
  'vep:clearCache': CACHE,
  'hpo:clearCache': CACHE,
  'reference-services:setPolicy':
    'What a page offers is read when it opens; the server refuses a lookup that was switched off.'
}

const WRITES = Object.entries(DISPATCHER_SECURITY_MAP)
  .filter(([, policy]) => policy.kind === 'write')
  .map(([key]) => key)
const isAnnounced = (key: string): boolean =>
  ANNOTATION_CHANGES[key] !== undefined || CASE_CHANGES[key] !== undefined

afterEach(() => vi.restoreAllMocks())

describe('changes are announced to other users', () => {
  test('every writing method announces its change or says why not', () => {
    const forgotten = WRITES.filter((key) => !isAnnounced(key) && NOT_ANNOUNCED[key] === undefined)
    expect(forgotten, 'announce these in annotation-events.ts or case-events.ts').toEqual([])
  })

  test('nothing is listed twice, or is no writing method', () => {
    const listed = [ANNOTATION_CHANGES, CASE_CHANGES, NOT_ANNOUNCED].flatMap(Object.keys)
    expect(listed.filter((key) => !WRITES.includes(key))).toEqual([])
    expect(new Set(listed).size).toBe(listed.length)
  })

  test.each(WRITES.filter(isAnnounced))('%s publishes a hint once it is stored', async (key) => {
    const publishHint = vi.fn()
    // Fits every method: ids, and an object for those that take one.
    const id = Object.assign(3, { id: 3, groupId: 3 })
    const args = [id, 4, { starred: true, sex: 'female' }, 'x', { starred: true }]
    if (key === 'annotations:batchUpsertPerCase') args[1] = [4] as never
    const invoke = announcingChange(
      key,
      args,
      { headers: {} } as never,
      { statusCode: 200 } as never,
      { publishHint },
      async () => ({ id: 3 })
    )
    expect(publishHint).not.toHaveBeenCalled()
    await invoke()
    expect(publishHint).toHaveBeenCalled()
  })

  test.each(['constructor', 'toString', '__proto__'])(
    'no inherited method announces anything: %s',
    (key) => {
      const invoke = async (): Promise<unknown> => null
      const hub = { publishHint: vi.fn() }
      expect(announcingChange(key, [], {} as never, {} as never, hub, invoke)).toBe(invoke)
    }
  )
})
