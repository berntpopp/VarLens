/**
 * What a user of the web server reads when a file of an import fails. The
 * result is a 200 answer, so the rule for thrown errors (dispatcher-errors.ts)
 * did not reach it: server paths and raw Postgres text went to the browser.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { runSessionBatchImport } from '../../src/main/ipc/handlers/batch-import-session'
import { ConflictError, ImportFileError } from '../../src/main/ipc/errors'
import { buildDispatcher } from '../../src/web/server/dispatcher'
import {
  stageExistingFileUpload,
  type StagedUpload
} from '../../src/web/server/routes/upload-staging'
import { mainLogger as webLogger } from '../../src/web/stubs/main-logger-stub'
import {
  makeDeps,
  startBatchAndAwaitResult,
  startImportAndAwaitResult
} from './helpers/dispatcher-adapters'

const GENERIC = 'An unexpected error occurred. Please try again.'
const RAW = 'null value in column "chr" of relation "variants_p7" violates not-null constraint'

function webRequest() {
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
  return { log, session: { user: { id: 1, username: 'admin', role: 'admin' } } }
}

let tempDir: string
beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-failures-'))
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('VARLENS_RECOVERY_KEY_DIR', tempDir)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(tempDir, { recursive: true, force: true })
})

async function stageFiles(): Promise<StagedUpload[]> {
  return await Promise.all(
    ['Mustermann.vcf', 'Other.vcf'].map(async (originalName) => {
      const sourcePath = join(tempDir, originalName)
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      return await stageExistingFileUpload({ userId: 1, originalName, sourcePath })
    })
  )
}

describe('failed files in an import result (web)', () => {
  test('multi-file: a raw error is replaced and logged, a written one is kept', async () => {
    const { deps, importMultiFile, reply } = makeDeps()
    const [first, second] = await stageFiles()
    const file = (filePath: string, extra: object) => ({
      filePath,
      variantType: 'snv',
      variantCount: 0,
      ...extra
    })
    importMultiFile.mockResolvedValueOnce({
      caseId: 0,
      variantCount: 0,
      skipped: 0,
      errors: [],
      elapsed: 1,
      files: [
        file(first.storedPath, { error: RAW }),
        file(second.storedPath, { error: 'Genome build mismatch: ...', errorCode: 'VALIDATION' })
      ]
    })
    const request = webRequest()
    const { result } = await startImportAndAwaitResult(
      'import:startMultiFile',
      buildDispatcher(deps).overrides,
      [
        'Case M',
        [first, second].map(({ ref }) => ({
          filePath: ref,
          variantType: 'snv',
          caller: null,
          annotationFormat: null
        })),
        { genomeBuild: 'GRCh38', selectedSample: 'S' }
      ],
      request,
      reply,
      deps
    )

    expect((result as { files: object[] }).files).toEqual([
      file(first.ref, { error: GENERIC }),
      file(second.ref, { error: 'Genome build mismatch: ...' })
    ])
    expect(request.log.error).toHaveBeenCalledTimes(1)
    expect(request.log.error.mock.calls[0][0].err.message).toBe(RAW)
  })

  test('batch: the same for every file', async () => {
    const { deps, importSingleFile, reply } = makeDeps()
    importSingleFile
      .mockRejectedValueOnce(Object.assign(new Error(RAW), { code: '23502' }))
      .mockRejectedValueOnce(new ImportFileError('No genome build: choose one.'))
    const request = webRequest()
    const { result } = await startBatchAndAwaitResult(
      buildDispatcher(deps).overrides,
      [
        (await stageFiles()).map(({ ref }) => ref),
        'skip',
        undefined,
        `failure-texts-${Date.now()}`
      ],
      request,
      reply,
      deps
    )

    expect((result as { details: Array<{ error: string }> }).details.map((d) => d.error)).toEqual([
      GENERIC,
      'No genome build: choose one.'
    ])
    expect(JSON.stringify(vi.mocked(deps.events.publish).mock.calls)).not.toContain('variants_p7')
    expect(request.log.error.mock.calls.map(([fields]) => fields.err?.message)).toContain(RAW)
  })

  test('desktop keeps the message of the error', async () => {
    const { deps, importSingleFile } = makeDeps()
    importSingleFile
      .mockRejectedValueOnce(new Error('connection to 10.0.0.5 refused'))
      .mockRejectedValueOnce(new ConflictError('An import is already running'))
    const result = await runSessionBatchImport({
      files: ['a.vcf', 'b.vcf'].map((fileName) => ({
        inputPath: fileName,
        storedPath: fileName,
        fileName
      })),
      duplicateStrategy: 'skip',
      session: deps.session,
      callbacks: {},
      signal: new AbortController().signal
    })
    expect(result.details.map((detail) => detail.error)).toEqual([
      'connection to 10.0.0.5 refused',
      'An import is already running'
    ])
  })
})

test('the web logger redacts what the desktop logger redacts', () => {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  webLogger.error("open '/srv/Mustermann.vcf' failed", 'import')
  expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({
    source: 'import',
    msg: "open '[REDACTED:PATH]' failed"
  })
})
