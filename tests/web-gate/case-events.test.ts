/**
 * Cases are shared: whoever changes what is known about one, every signed-in
 * user's stream is told where. Real dispatcher and hub, storage is a stub.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import fastify, { type FastifyInstance } from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'

import { caseMetadataManifest } from '../../src/shared/ipc/parity-manifest/workflow'
import { CASE_CHANGES } from '../../src/web/server/case-events'
import { buildDispatcher, registerDispatcher } from '../../src/web/server/dispatcher'
import { WebEventHub } from '../../src/web/server/events'
import { makeDeps } from './helpers/dispatcher-adapters'

let app: FastifyInstance
let hub: WebEventHub
let harness: ReturnType<typeof makeDeps>

beforeEach(() => {
  hub = new WebEventHub()
  harness = makeDeps()
  const deps = { ...harness.deps, events: hub }
  app = fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  app.addHook('preHandler', async (request) => {
    request.session = {
      user: { id: 7, username: 'writer', role: 'analyst', passwordChangedAt: null }
    } as never
  })
  registerDispatcher(app, deps, buildDispatcher(deps).overrides)
})
afterEach(() => app.close())

const call = (method: string, args: unknown[]) =>
  app.inject({
    method: 'POST',
    url: `/api/${method}`,
    payload: { args },
    headers: { 'x-varlens-client': 'tab-1' }
  })

/** What the stream of another user, who changed nothing, is sent. */
const announced = () =>
  hub
    .replaySince(`${hub.bootId}.0`, { userId: 8, role: 'viewer' })!
    .map(({ type, payload }) => [type, payload])
const event = (caseId: number | null, kind: string) => [
  'case-metadata:changed',
  { caseId, kind, origin: 'tab-1' }
]

describe('changed cases are announced to every user', () => {
  test.each([
    ['case-metadata/upsert', [3, { age: 41 }], 3, 'metadata'],
    ['case-metadata/upsert', [3, { sex: 'female' }], 3, 'sex'],
    ['case-metadata/assignHpoTerm', [3, 'HP:0001250', 'Seizure'], 3, 'hpo'],
    ['case-metadata/removeHpoTerm', [3, 'HP:0001250'], 3, 'hpo'],
    ['case-metadata/assignCohort', [3, 5], 3, 'cohorts'],
    ['case-metadata/removeCohort', [3, 5], 3, 'cohorts'],
    ['case-metadata/setCohorts', [3, [5]], 3, 'cohorts'],
    ['case-metadata/createCohort', ['Trios'], null, 'cohort-list'],
    ['case-metadata/updateCohort', [5, { name: 'Trios' }], null, 'cohort-list'],
    ['case-metadata/deleteCohort', [5], null, 'cohort-list'],
    ['case-metadata/upsertDataInfo', [3, { data_notes: 'x' }], 3, 'data-info'],
    ['case-metadata/upsertExternalId', [3, 'MRN', '12'], 3, 'data-info'],
    ['case-metadata/deleteExternalId', [3, 'MRN'], 3, 'data-info'],
    ['case-comments/create', [3, 'Treatment', 'text'], 3, 'comments'],
    ['case-comments/update', [8, 'text'], 3, 'comments'],
    ['case-comments/delete', [8], 3, 'comments'],
    ['case-metrics/upsert', [3, 2, { numeric_value: 1 }], 3, 'metrics'],
    ['case-metrics/delete', [3, 2], 3, 'metrics']
  ])('%s %j', async (method, args, caseId, kind) => {
    harness.writeExecute.mockResolvedValue({ id: 8, case_id: 3 })
    const { statusCode, body } = await call(method, args)
    expect(statusCode, body).toBe(200)
    // Where, which kind and which tab: no value, text, term or name.
    expect(announced()).toEqual([event(caseId, kind)])
  })

  test('no method that writes case metadata is left out', () => {
    const writes = Object.entries(caseMetadataManifest)
      .filter(([, entry]) => 'audit' in entry && entry.audit === 'write')
      .map(([method]) => `case-metadata:${method}`)
    expect(writes.length).toBeGreaterThan(10)
    expect(writes.filter((key) => CASE_CHANGES[key] === undefined)).toEqual([])
  })

  test('a change that failed is not announced, nor is reading', async () => {
    harness.writeExecute.mockRejectedValue(new Error('database is down'))
    await call('case-metadata/upsert', [3, { age: 41 }])
    await call('case-comments/list', [3])
    expect(announced()).toEqual([])
  })
})
