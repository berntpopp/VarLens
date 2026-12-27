/**
 * An argument the caller leaves out before a later one becomes `null` in the
 * request's JSON. No web method may refuse it, and a `null` that means
 * something (annotations.batchGet without a case) must arrive as one.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import AdmZip from 'adm-zip'
import fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { buildDispatcher, registerDispatcher } from '../../src/web/server/dispatcher'
import { stageExistingFileUpload } from '../../src/web/server/routes/upload-staging'
import { OMITTED_ARGUMENT_CALLS } from '../shared/ipc/omitted-argument-calls'
import { makeDeps, withSession } from './helpers/dispatcher-adapters'

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'varlens-omitted-'))
  vi.stubEnv('VARLENS_RECOVERY_KEY_DIR', dir)
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

async function upload(originalName: string, content: string | Buffer): Promise<string> {
  const sourcePath = join(dir, originalName)
  await writeFile(sourcePath, content)
  return (await stageExistingFileUpload({ userId: 1, originalName, sourcePath })).ref
}

async function send(method: string, args: unknown[]) {
  const made = makeDeps()
  const app = fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  withSession(app as never)
  registerDispatcher(app, made.deps, buildDispatcher(made.deps).overrides)
  const zip = new AdmZip()
  zip.addFile('case.json', Buffer.from('{"variants":[]}'))
  const body = JSON.stringify({ args })
    .replace('"UPLOAD"', JSON.stringify(await upload('case.json', '{"variants":[]}')))
    .replace('"ZIP"', JSON.stringify(await upload('cases.zip', zip.toBuffer())))
  const response = await app.inject({
    method: 'POST',
    url: `/api/${method.replace('.', '/')}`,
    headers: { 'content-type': 'application/json' },
    payload: body
  })
  await app.close()
  return { response, ...made }
}

describe('web methods whose optional arguments are left out', () => {
  const calls = Object.entries(OMITTED_ARGUMENT_CALLS).flatMap(([method, args]) =>
    args === null ? [] : [[method, args] as const]
  )

  test.each(calls)('%s', async (method, args) => {
    const { response } = await send(method, [...args])
    expect(response.statusCode, response.body).not.toBe(400)
    expect(response.statusCode, response.body).not.toBe(404)
  })

  test('a null with a meaning stays null', async () => {
    const { execute } = await send('annotations.batchGet', [
      ...OMITTED_ARGUMENT_CALLS['annotations.batchGet']
    ])
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'annotations:batchGet',
        params: expect.arrayContaining([null])
      })
    )
  })
})
