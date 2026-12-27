/**
 * Web ZIP batch import (P-08, PR-W9a): the empirical `zip-probe.cjs`
 * scenario as a test. Upload → inspect → extract through the dispatcher
 * overrides, for a plain and an encrypted archive.
 *
 * Before: the web client derived "encrypted" from
 * `testZipPassword(ref, '')`, which is `{ success: false }` for an archive
 * WITHOUT encrypted entries, so every plain ZIP was reported as
 * password-protected. `batch-import:inspectZip` uses the same `inspectZip`
 * as desktop `selectZip`.
 */
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { mainLogger } from '../../src/main/services/MainLogger'
import { buildDispatcher, registerDispatcher } from '../../src/web/server/dispatcher'
import { stageExistingFileUpload } from '../../src/web/server/routes/upload-staging'
import type { ZipExtraction } from '../../src/shared/types/import'
import { writeEncryptedZip, writePlainZip } from '../utils/zip-fixtures'
import { makeDeps } from './helpers/dispatcher-adapters'

const USER_ID = 7
const request = { session: { user: { id: USER_ID, username: 'analyst', role: 'user' } } }

let tempDir: string
const previous = { nodeEnv: process.env.NODE_ENV, keyDir: process.env.VARLENS_RECOVERY_KEY_DIR }

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-zip-'))
  process.env.NODE_ENV = 'production'
  process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
})

afterEach(async () => {
  if (previous.nodeEnv === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = previous.nodeEnv
  if (previous.keyDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
  else process.env.VARLENS_RECOVERY_KEY_DIR = previous.keyDir
  await rm(tempDir, { recursive: true, force: true })
})

async function stageZip(name: string, write: (path: string) => void): Promise<string> {
  const sourcePath = join(tempDir, name)
  write(sourcePath)
  const upload = await stageExistingFileUpload({ userId: USER_ID, originalName: name, sourcePath })
  return upload.ref
}

async function invoke(method: string, args: unknown[]) {
  const { deps, reply } = makeDeps()
  const { overrides } = buildDispatcher(deps)
  const result = await overrides[`batch-import:${method}`].handle(
    args,
    request as never,
    reply as never,
    deps
  )
  return { result, reply }
}

describe('web ZIP batch import', () => {
  test('a plain ZIP is not password-protected and extracts its cases', async () => {
    const ref = await stageZip('plain.zip', (path) =>
      writePlainZip(path, {
        'HG001.json': '{"variants":[]}',
        'HG003.vcf': '##fileformat=VCFv4.2\n',
        'notes.txt': 'skip me'
      })
    )

    const inspected = await invoke('inspectZip', [ref])
    expect(inspected.result).toEqual({ isEncrypted: false })

    const extracted = await invoke('extractZip', [ref, ''])
    const body = extracted.result as ZipExtraction
    expect(body.errors).toEqual([])
    expect(body.files).toHaveLength(2)
    expect(body.files.some((ref) => /^web-upload:.*HG001\.json$/.test(ref))).toBe(true)
    expect(body.files.some((ref) => /^web-upload:.*HG003\.vcf$/.test(ref))).toBe(true)
    expect(body.ignored).toEqual({ count: 1, names: ['notes.txt'] })
  })

  test('an encrypted ZIP is reported as protected and opens with the right password', async () => {
    const ref = await stageZip('secret.zip', (path) =>
      writeEncryptedZip(path, 'HG002.json', '{"variants":[]}', 'hunter2')
    )

    expect((await invoke('inspectZip', [ref])).result).toEqual({ isEncrypted: true })
    expect((await invoke('testZipPassword', [ref, 'wrong'])).result).toEqual({ success: false })
    expect((await invoke('testZipPassword', [ref, 'hunter2'])).result).toEqual({ success: true })

    const extracted = (await invoke('extractZip', [ref, 'hunter2'])).result as { files: string[] }
    expect(extracted.files).toHaveLength(1)
  })

  test('says what is wrong with an archive, and logs none of its names', async () => {
    const { deps } = makeDeps()
    const app = fastify()
    app.setValidatorCompiler(validatorCompiler)
    app.setSerializerCompiler(serializerCompiler)
    app.addHook('preHandler', async (req) => {
      req.session = request.session as never
    })
    registerDispatcher(app, deps, buildDispatcher(deps).overrides)
    const post = (method: string, ...args: unknown[]) =>
      app.inject({ method: 'POST', url: `/api/batchImport/${method}`, payload: { args } })
    const lines: string[] = []
    const sink = ((line: string) => lines.push(line)) as never
    const spies = [
      vi.spyOn(process.stderr, 'write').mockImplementation(sink),
      vi.spyOn(process.stdout, 'write').mockImplementation(sink),
      vi.spyOn(mainLogger, 'error').mockImplementation(sink)
    ]
    try {
      const twice = await stageZip('twice.zip', (path) =>
        writePlainZip(path, { 'a/Mustermann.vcf': '#', 'b/Mustermann.vcf': '#' })
      )
      const refused = await post('extractZip', twice, '')
      expect(refused.statusCode).toBe(400)
      expect(refused.json().userMessage).toContain('Duplicate flattened basename Mustermann.vcf')

      const garbage = await stageZip('garbage.zip', (path) => writeFileSync(path, 'no archive'))
      for (const method of ['inspectZip', 'extractZip']) {
        const damaged = await post(method, garbage, '')
        expect(damaged.statusCode).toBe(400)
        expect(damaged.json().userMessage).toMatch(/Failed to (inspect|open) ZIP archive/)
        expect(damaged.body).not.toContain(tempDir)
      }
      expect(lines.length).toBeGreaterThan(0)
      expect(lines.join('\n')).not.toContain('Mustermann')
    } finally {
      for (const spy of spies) spy.mockRestore()
      await app.close()
    }
  })

  test('inspectZip only accepts the caller’s own upload refs', async () => {
    const bad = await invoke('inspectZip', ['/etc/passwd'])
    expect(bad.reply.code).toHaveBeenCalledWith(400)

    const missing = await invoke('inspectZip', ['web-upload:nope/x.zip'])
    expect(missing.reply.code).toHaveBeenCalledWith(404)
  })
})
