/**
 * Dispatcher error-response hardening (code-scanning alerts #16-#25:
 * js/stack-trace-exposure, js/reflected-xss, js/xss-through-exception).
 *
 * Contract locked here:
 *  - every dispatcher response is `application/json` with `nosniff`, so a
 *    reflected value or exception text can never be rendered as HTML;
 *  - error bodies keep the structured SerializableError fields
 *    (code / message / userMessage / details) but never a stack trace,
 *    whatever shape the thrown value had;
 *  - the 404 body only echoes route params that are plain identifiers.
 */
import { afterEach, describe, expect, test } from 'vitest'
import fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'

import { buildDispatcher, registerDispatcher } from '../../src/web/server/dispatcher'
import {
  registerErrorHandler,
  sanitizeErrorDetails,
  toSerializableWebError
} from '../../src/web/server/dispatcher-errors'
import { serializeErrorForTechnicalLog } from '../../src/web/server/request-logging'
import { makeDeps } from './helpers/dispatcher-adapters'

const STACK_FRAME = /\n\s+at\s/

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

function buildApp(
  deps: ReturnType<typeof makeDeps>['deps'],
  logger: FastifyServerOptions['logger'] = false
): FastifyInstance {
  const instance: FastifyInstance = fastify({ logger })
  instance.setValidatorCompiler(validatorCompiler)
  instance.setSerializerCompiler(serializerCompiler)
  instance.addHook('preHandler', async (request) => {
    request.session = {
      user: { id: 1, username: 'analyst', role: 'user', passwordChangedAt: null }
    } as never
  })
  registerDispatcher(instance, deps, buildDispatcher(deps).overrides)
  return instance
}

function expectJsonHeaders(headers: Record<string, unknown>): void {
  expect(String(headers['content-type'])).toMatch(/^application\/json/)
  expect(headers['x-content-type-options']).toBe('nosniff')
}

function expectNoStack(body: string): void {
  expect(body).not.toContain('"stack"')
  expect(body).not.toMatch(STACK_FRAME)
  expect(body).not.toContain('dispatcher-error-hardening.test')
}

describe('web dispatcher: error responses never expose stack traces', () => {
  test('an Error thrown by a read task becomes a JSON 500 without its stack', async () => {
    const { deps, execute } = makeDeps()
    execute.mockRejectedValueOnce(new Error('boom <img src=x onerror=alert(1)>'))
    app = buildApp(deps)

    const res = await app.inject({
      method: 'POST',
      url: '/api/variants/typeCounts',
      payload: { args: [1] }
    })

    expect(res.statusCode).toBe(500)
    expectJsonHeaders(res.headers)
    expectNoStack(res.body)
    expect(res.json()).toEqual({
      code: 'UNKNOWN',
      message: 'internal server error',
      userMessage: 'An unexpected error occurred. Please try again.'
    })
  })

  test('an IpcError-shaped Error keeps its structured fields but drops stack and extras', async () => {
    const { deps, writeExecute } = makeDeps()
    const thrown = Object.assign(new Error('constraint failed'), {
      code: 'UNIQUE_CONSTRAINT',
      userMessage: 'Already exists.',
      details: { table: 'gene_lists', stack: 'Error: inner\n    at secret.ts:1:1' },
      sql: 'INSERT INTO secret_table VALUES ($1)'
    })
    writeExecute.mockRejectedValueOnce(thrown)
    app = buildApp(deps)

    const res = await app.inject({
      method: 'POST',
      url: '/api/geneLists/create',
      payload: { args: ['x'] }
    })

    // The legacy UNIQUE_CONSTRAINT code maps to 409 like CONFLICT.
    expect(res.statusCode).toBe(409)
    expectJsonHeaders(res.headers)
    expectNoStack(res.body)
    expect(res.body).not.toContain('secret_table')
    expect(res.json()).toEqual({
      code: 'UNIQUE_CONSTRAINT',
      message: 'constraint failed',
      userMessage: 'Already exists.',
      details: { table: 'gene_lists' }
    })
  })

  // A 500 used to carry the raw message (table, constraint and path names) and
  // the details to every signed-in user.
  test('a thrown plain object says no more than an Error', async () => {
    const { deps, execute } = makeDeps()
    const inner = new Error('inner failure')
    execute.mockRejectedValueOnce({
      message: 'outer failure',
      stack: 'Error: outer\n    at leak.ts:9:9',
      cause: inner,
      nested: { stack: 'x\n    at deep.ts:1:1', ok: 1 }
    })
    app = buildApp(deps)

    const res = await app.inject({
      method: 'POST',
      url: '/api/variants/typeCounts',
      payload: { args: [1] }
    })

    expect(res.statusCode).toBe(500)
    expectJsonHeaders(res.headers)
    expectNoStack(res.body)
    expect(res.json()).toEqual({
      code: 'UNKNOWN',
      message: 'internal server error',
      userMessage: 'An unexpected error occurred. Please try again.'
    })
  })

  test.each([
    [
      '23503',
      'insert or update on table "case_metadata" violates foreign key constraint "x_fkey"',
      'Key (case_id)=(99) is not present in table "cases_all".',
      404,
      'NOT_FOUND'
    ],
    [
      '23505',
      'duplicate key value violates unique constraint "case_metadata_pkey"',
      'Key (id)=(1) already exists.',
      409,
      'CONFLICT'
    ],
    [
      '22021',
      'invalid byte sequence for encoding "UTF8": 0x00',
      undefined,
      400,
      'INVALID_PARAMETERS'
    ],
    ['42P01', 'relation "case_metadata" does not exist', undefined, 500, 'UNKNOWN']
  ])('Postgres %s (%s) keeps its text out of the response', async (...row) => {
    const [code, message, detail, status, errorCode] = row
    const { deps, writeExecute } = makeDeps()
    writeExecute.mockRejectedValueOnce(
      Object.assign(new Error(message), { code, detail, table: 'case_metadata', severity: 'ERROR' })
    )
    app = buildApp(deps)

    const res = await app.inject({
      method: 'POST',
      url: '/api/caseMetadata/upsert',
      payload: { args: [99, {}] }
    })

    expect(res.statusCode, res.body).toBe(status)
    expect(res.json()).toMatchObject({ code: errorCode })
    expect(res.body).not.toMatch(/constraint "|relation "|encoding|_fkey|_pkey|cases_all/)
  })

  test.each([
    [
      Object.assign(new Error('violates foreign key constraint "x_fkey"'), {
        code: '23503',
        table: 'case_metadata',
        constraint: 'x_fkey',
        detail: 'Key (name)=(Mustermann) is not present'
      }),
      { code: 'NOT_FOUND', err: { code: '23503', table: 'case_metadata', constraint: 'x_fkey' } }
    ],
    [
      Object.assign(new Error("ENOENT: no such file, open '/srv/Mustermann.vcf'"), {
        code: 'ENOENT',
        path: '/srv/Mustermann.vcf'
      }),
      { code: 'FILE_NOT_FOUND', err: { message: "ENOENT: no such file, open '[REDACTED:PATH]'" } }
    ]
  ])('a mapped driver error is a 404 without its text, which is logged', async (error, line) => {
    const { deps, writeExecute } = makeDeps()
    writeExecute.mockRejectedValueOnce(error)
    const lines: string[] = []
    app = buildApp(deps, {
      stream: { write: (text: string) => lines.push(text) },
      serializers: { err: (err: unknown) => serializeErrorForTechnicalLog(err) }
    })

    const res = await app.inject({
      method: 'POST',
      url: '/api/caseMetadata/upsert',
      payload: { args: [99, {}] }
    })

    expect(res.statusCode).toBe(404)
    expect(res.body).not.toMatch(/srv|Mustermann|x_fkey/)
    const logged = lines.map((text) => JSON.parse(text)).find((entry) => entry.err !== undefined)
    expect(logged).toMatchObject(line)
    expect(lines.join('')).not.toContain('Mustermann')
  })

  test('routes outside the dispatcher follow the same rule', async () => {
    app = fastify()
    registerErrorHandler(app)
    app.get('/fault', async () => {
      throw new Error('ENOSPC: /srv/varlens/uploads/x')
    })
    app.get('/refused', async () => {
      throw Object.assign(new Error('Rate limit exceeded'), { statusCode: 429 })
    })

    const fault = await app.inject({ method: 'GET', url: '/fault' })
    expect(fault.statusCode).toBe(500)
    expect(fault.json()).toEqual({
      code: 'UNKNOWN',
      message: 'internal server error',
      userMessage: 'An unexpected error occurred. Please try again.'
    })
    const refused = await app.inject({ method: 'GET', url: '/refused' })
    expect(refused.statusCode).toBe(429)
    expect(refused.json()).toMatchObject({ message: 'Rate limit exceeded' })
  })

  test('a successful response is served as JSON with nosniff', async () => {
    const { deps } = makeDeps()
    app = buildApp(deps)

    const res = await app.inject({
      method: 'POST',
      url: '/api/caseMetadata/getCohortByName',
      payload: { args: ['<script>alert(1)</script>'] }
    })

    expect(res.statusCode).toBe(200)
    expectJsonHeaders(res.headers)
    expect(res.json()).toEqual({
      task: { type: 'case-metadata:getCohortByName', params: ['<script>alert(1)</script>'] }
    })
  })

  test('404 echoes plain identifiers but drops anything that is not one', async () => {
    const { deps } = makeDeps()
    app = buildApp(deps)

    const plain = await app.inject({ method: 'POST', url: '/api/nope/missingMethod' })
    expect(plain.statusCode).toBe(404)
    expectJsonHeaders(plain.headers)
    expect(plain.json()).toMatchObject({
      code: 'NOT_FOUND',
      details: { domain: 'nope', method: 'missingMethod' }
    })

    const hostile = await app.inject({
      method: 'POST',
      url: `/api/nope/${encodeURIComponent('<svg onload=alert(1)>')}`
    })
    expect(hostile.statusCode).toBe(404)
    expectJsonHeaders(hostile.headers)
    expect(hostile.body).not.toContain('<svg')
    expect(hostile.json()).toEqual({
      code: 'NOT_FOUND',
      message: 'unknown method',
      userMessage: 'Unknown API method.',
      details: { domain: 'nope' }
    })
  })
})

describe('dispatcher-errors helpers', () => {
  test('toSerializableWebError never returns the thrown object itself', () => {
    const thrown = Object.assign(new Error('x'), { code: 'NOT_FOUND', userMessage: 'y' })
    const out = toSerializableWebError(thrown)
    expect(out).not.toBe(thrown)
    expect(Object.keys(out).sort()).toEqual(['code', 'message', 'userMessage'])
  })

  test('unknown error codes collapse to UNKNOWN', () => {
    const out = toSerializableWebError({ code: 'EVIL', message: 'm', userMessage: 'u' })
    expect(out.code).toBe('UNKNOWN')
  })

  test('sanitizeErrorDetails bounds depth and drops functions and stacks', () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } }
    const out = sanitizeErrorDetails({
      deep,
      fn: () => 1,
      stack: 's',
      list: [1, 'two', { stack: 'z' }]
    })
    expect(out).toEqual({
      deep: { a: { b: { c: '[truncated]' } } },
      list: [1, 'two', {}]
    })
  })

  test('sanitizeErrorDetails returns undefined for non-objects', () => {
    expect(sanitizeErrorDetails(undefined)).toBeUndefined()
    expect(sanitizeErrorDetails('text')).toBeUndefined()
  })
})
