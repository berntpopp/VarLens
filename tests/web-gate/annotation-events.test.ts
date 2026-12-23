/**
 * Cases are shared: whoever changes an annotation or a tag, every signed-in
 * user's stream is told where. Real dispatcher and hub, storage is a stub.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import fastify, { type FastifyInstance } from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'

import { buildDispatcher, registerDispatcher } from '../../src/web/server/dispatcher'
import { WebEventHub } from '../../src/web/server/events'
import { makeDeps } from './helpers/dispatcher-adapters'

let app: FastifyInstance
let hub: WebEventHub
let harness: ReturnType<typeof makeDeps>
let role: 'viewer' | 'analyst'

beforeEach(() => {
  role = 'analyst'
  hub = new WebEventHub()
  harness = makeDeps()
  const deps = { ...harness.deps, events: hub }
  app = fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  app.addHook('preHandler', async (request) => {
    request.session = {
      user: { id: 7, username: 'writer', role, passwordChangedAt: null }
    } as never
  })
  registerDispatcher(app, deps, buildDispatcher(deps).overrides)
})
afterEach(() => app.close())

const call = (method: string, args: unknown[], headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: `/api/${method}`, payload: { args }, headers })

/** What the stream of another user, who changed nothing, is sent. */
const announced = () =>
  hub.replaySince(`${hub.bootId}.0`, { userId: 8, isAdmin: false } as never)!.map((e) => {
    expect(e.type).toBe('variants:annotationChanged')
    return e.payload
  })

const LOCUS = ['1', 100, 'A', 'T']
const AT = { chr: '1', pos: 100, ref: 'A', alt: 'T', genomeBuild: 'GRCh38' }
const EVERYWHERE = { caseId: null, variantId: null }
const row = { caseId: 3, variantId: 9 }
const TRANSCRIPT = {
  transcript_id: 'NM_000492.4',
  gene_symbol: 'CFTR',
  consequence: 'HIGH',
  func: 'stop_gained',
  cdna: null,
  aa_change: null,
  hpo_sim_score: null,
  moi: null,
  is_selected: 1
}

describe('changed annotations are announced to every user', () => {
  test.each([
    ['annotations/upsertPerCase', [3, 9, { starred: true }], { ...row, kind: 'star' }],
    ['annotations/upsertPerCase', [3, 9, { per_case_comment: 'x' }], { ...row, kind: 'comment' }],
    [
      'annotations/upsertGlobal',
      [...LOCUS, { acmg_classification: 'Benign' }, 'GRCh38'],
      { ...EVERYWHERE, kind: 'acmg', global: AT }
    ],
    ['tags/assignVariantTag', [3, 9, 2], { ...row, kind: 'tag' }],
    ['tags/removeVariantTag', [3, 9, 2], { ...row, kind: 'tag' }],
    ['tags/setVariantTags', [3, 9, [2]], { ...row, kind: 'tag' }],
    ['tags/create', ['Hot', '#ff0000'], { ...EVERYWHERE, kind: 'tag-list' }],
    ['tags/update', [2, { name: 'Cold' }], { ...EVERYWHERE, kind: 'tag-list' }],
    ['tags/delete', [2], { ...EVERYWHERE, kind: 'tag-list' }]
  ])('%s %j', async (method, args, event) => {
    const { statusCode } = await call(method, args)
    expect(statusCode).toBe(200)
    expect(announced()).toEqual([event])
  })

  test('a bulk change is one event of each kind, without the rows', async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => i + 1)
    await call('annotations/batchUpsertPerCase', [3, ids, { starred: true }])
    await call('annotations/batchUpsertPerCase', [3, ids, { tag_id: 2 }])
    await call('annotations/batchUpsertPerCase', [3, ids, { tag_id: 2, starred: true }])
    await call('annotations/batchUpsertPerCase', [3, [9], { starred: true }])
    expect(announced()).toEqual([
      { caseId: 3, variantId: null, kind: 'star' },
      { caseId: 3, variantId: null, kind: 'tag' },
      { caseId: 3, variantId: null, kind: 'star' },
      { caseId: 3, variantId: null, kind: 'tag' },
      { caseId: 3, variantId: 9, kind: 'star' }
    ])
  })

  test('a save of several kinds announces each of them', async () => {
    const both = { per_case_comment: 'x', acmg_classification: 'Benign', acmg_evidence: '{}' }
    await call('annotations/upsertPerCase', [3, 9, both])
    expect(announced()).toEqual([
      { ...row, kind: 'acmg' },
      { ...row, kind: 'comment' }
    ])
  })

  test.each([
    ['transcripts/switch', [9, 'NM_000492.4']],
    ['transcripts/insertAndSwitch', [9, TRANSCRIPT]]
  ])('%s names the variant and its case, no transcript', async (method, args) => {
    harness.writeExecute.mockResolvedValue({ success: true, caseId: 3 })
    const { statusCode, body } = await call(method, args)
    expect(statusCode, body).toBe(200)
    expect(announced()).toEqual([{ ...row, kind: 'transcript' }])
  })

  test('says nothing about the content or the writer, only which tab sent it', async () => {
    const comment = 'mother is a carrier'
    await call('annotations/upsertPerCase', [3, 9, { per_case_comment: comment }], {
      'x-varlens-client': 'tab-1'
    })
    await call('annotations/upsertPerCase', [3, 9, { starred: true }], {
      'x-varlens-client': 'Dr. Jane Doe <jane@example.org>'
    })
    expect(announced()).toEqual([
      { ...row, kind: 'comment', origin: 'tab-1' },
      { ...row, kind: 'star' }
    ])
  })

  test('a change that was refused or failed is not announced', async () => {
    expect((await call('annotations/upsertPerCase', [3, 'x', {}])).statusCode).toBe(400)
    expect((await call('tags/assignVariantTag', [3, 9])).statusCode).toBe(400)
    harness.writeExecute.mockRejectedValue(new Error('database is down'))
    expect((await call('tags/assignVariantTag', [3, 9, 2])).statusCode).toBeGreaterThan(400)
    role = 'viewer'
    expect((await call('tags/assignVariantTag', [3, 9, 2])).statusCode).toBe(403)
    expect(announced()).toEqual([])
  })

  test('a stored change is announced although its audit entry fails', async () => {
    harness.writeExecute.mockImplementation(async (task) => {
      if ((task as { type: string }).type === 'audit:append') throw new Error('audit is down')
      return {}
    })
    await call('tags/assignVariantTag', [3, 9, 2])
    expect(announced()).toEqual([{ ...row, kind: 'tag' }])
  })

  test('reading is not announced', async () => {
    await call('tags/list', [])
    await call('annotations/getForVariant', [3, ...LOCUS])
    expect(announced()).toEqual([])
  })
})
