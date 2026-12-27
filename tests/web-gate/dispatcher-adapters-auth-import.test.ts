import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, describe, expect, test, vi } from 'vitest'

import { jobRunner } from '../../src/main/services/jobs/runner'
import { ErrorCode } from '../../src/shared/types/errors'
import { PasswordPolicyError } from '../../src/web/auth/PostgresWebAuthService'
import { buildDispatcher } from '../../src/web/server/dispatcher'
import { AppMetrics } from '../../src/web/server/metrics'
import { stageExistingFileUpload } from '../../src/web/server/routes/upload-staging'
import {
  makeDeps,
  startBatchAndAwaitResult,
  startImportAndAwaitResult
} from './helpers/dispatcher-adapters'

const ZIP_WITH_ONE_JSON_BASE64 =
  'UEsDBBQAAAgIAJRRwVwz5c4EEQAAAA8AAAARAAAAd2ViLXppcC1jYXNlLmpzb26rVkpOLE5Vsl' +
  'IqT01SquUCAFBLAQIUAxQAAAgIAJRRwVwz5c4EEQAAAA8AAAARAAAAAAAAAAAAAACkgQAAAAB3' +
  'ZWItemlwLWNhc2UuanNvblBLBQYAAAAAAQABAD8AAABAAAAAAAA='

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('web dispatcher adapters: auth and import', () => {
  test('auth.isAccountsEnabled delegates to the web auth service', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)

    const result = await overrides['auth:isAccountsEnabled'].handle(
      [],
      {} as never,
      reply as never,
      deps
    )

    expect(reply.code).not.toHaveBeenCalled()
    expect(result).toBe(false)
    expect(deps.authService.isAccountsEnabled).toHaveBeenCalledTimes(1)
  })

  test('auth.login records success and failure audit events without credentials', async () => {
    const { deps, reply, writeExecute } = makeDeps()
    const metrics = new AppMetrics({ app: 'varlens', environment: 'test' })
    deps.metrics = metrics
    deps.authService.authenticate = async (username: string, password: string) =>
      password === 'correct'
        ? {
            success: true,
            user: {
              id: 1,
              username,
              role: 'admin',
              password_changed_at: '2026-06-10T12:00:00.000Z'
            },
            mustChangePassword: false
          }
        : { success: false, user: null }
    const { overrides } = buildDispatcher(deps)
    const request = { session: {} }

    await overrides['auth:login'].handle(
      ['admin', 'correct'],
      request as never,
      reply as never,
      deps
    )
    await overrides['auth:login'].handle(
      ['admin', 'wrong'],
      { session: {} } as never,
      reply as never,
      deps
    )

    expect(writeExecute).toHaveBeenCalledWith({
      type: 'audit:append',
      params: [
        expect.objectContaining({
          action_type: 'auth_login_success',
          entity_type: 'user_account',
          entity_key: 'admin',
          user_name: 'admin',
          new_value: { success: true, role: 'admin', must_change_password: false }
        })
      ]
    })
    expect(writeExecute).toHaveBeenCalledWith({
      type: 'audit:append',
      params: [
        expect.objectContaining({
          action_type: 'auth_login_failure',
          entity_type: 'user_account',
          entity_key: 'login-attempt',
          user_name: null,
          new_value: { success: false, reason: 'invalid-credentials' }
        })
      ]
    })
    expect(JSON.stringify(writeExecute.mock.calls)).not.toContain('correct')
    expect(JSON.stringify(writeExecute.mock.calls)).not.toContain('wrong')
    const text = metrics.metricsText()
    expect(text).toContain(
      'varlens_operation_events_total{app="varlens",environment="test",failure_class="none",operation="auth-login",result="success"} 1'
    )
    expect(text).toContain(
      'varlens_operation_events_total{app="varlens",environment="test",failure_class="invalid-credentials",operation="auth-login",result="error"} 1'
    )
  })

  test('auth.login records locked failures without leaking submitted usernames', async () => {
    const { deps, reply, writeExecute } = makeDeps()
    deps.authService.authenticate = vi.fn(async () => ({
      success: false,
      user: null,
      locked: true
    }))
    const { overrides } = buildDispatcher(deps)

    const response = await overrides['auth:login'].handle(
      ['admin@example.test', 'wrong'],
      { session: {} } as never,
      reply as never,
      deps
    )

    // #507: an anonymous caller must not learn that the account exists.
    expect(response).toEqual({ success: false, user: null })
    expect(writeExecute).toHaveBeenCalledWith({
      type: 'audit:append',
      params: [
        expect.objectContaining({
          action_type: 'auth_login_failure',
          entity_type: 'user_account',
          entity_key: 'login-attempt',
          user_name: null,
          new_value: { success: false, reason: 'locked' }
        })
      ]
    })
    expect(JSON.stringify(writeExecute.mock.calls)).not.toContain('admin@example.test')
    expect(JSON.stringify(writeExecute.mock.calls)).not.toContain('wrong')
  })

  test('auth.logout records the authenticated session user', async () => {
    const { deps, reply, writeExecute } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = {
      session: {
        user: { id: 1, username: 'admin', role: 'admin', passwordChangedAt: null },
        delete: vi.fn()
      }
    }

    const result = await overrides['auth:logout'].handle([], request as never, reply as never, deps)

    expect(result).toEqual({ ok: true })
    expect(request.session.delete).toHaveBeenCalledTimes(1)
    expect(deps.authService.invalidateUser).toHaveBeenCalledWith('admin')
    expect(writeExecute).toHaveBeenCalledWith({
      type: 'audit:append',
      params: [
        expect.objectContaining({
          action_type: 'auth_logout',
          entity_type: 'user_account',
          entity_key: 'admin',
          user_name: 'admin',
          new_value: { success: true }
        })
      ]
    })
  })

  test('auth.changePassword records success, old-password failure, and policy failure without secrets', async () => {
    const { deps, reply, writeExecute } = makeDeps()
    deps.authService.changePassword = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new PasswordPolicyError('too-short', 'too short'))
    deps.authService.getUser = vi.fn(async (username: string) => ({
      id: 1,
      username,
      role: 'admin',
      password_changed_at: '2026-06-10T12:00:00.000Z'
    }))
    const { overrides } = buildDispatcher(deps)
    const request = {
      session: {
        user: { id: 1, username: 'admin', role: 'admin', passwordChangedAt: null },
        mustChangePassword: true,
        sid: 'sid-1'
      }
    }

    await overrides['auth:changePassword'].handle(
      ['old', 'new-password-1'],
      request as never,
      reply as never,
      deps
    )
    await overrides['auth:changePassword'].handle(
      ['bad-old', 'new-password-2'],
      request as never,
      reply as never,
      deps
    )
    await overrides['auth:changePassword'].handle(
      ['old', 'short'],
      request as never,
      reply as never,
      deps
    )

    const audits = writeExecute.mock.calls
      .map(([task]) => task)
      .filter((task) => task.type === 'audit:append')
      .map((task) => task.params[0])
    // Once, for the change that succeeded: the open event streams reconnect
    // with the new cookie instead of being revoked.
    expect(deps.events.reopenSession).toHaveBeenCalledExactlyOnceWith('sid-1')
    expect(audits).toEqual([
      expect.objectContaining({
        action_type: 'auth_password_change',
        entity_key: 'admin',
        user_name: 'admin',
        new_value: { success: true }
      }),
      expect.objectContaining({
        action_type: 'auth_password_change',
        entity_key: 'admin',
        user_name: 'admin',
        new_value: { success: false, reason: 'old-password-invalid' }
      }),
      expect.objectContaining({
        action_type: 'auth_password_change',
        entity_key: 'admin',
        user_name: 'admin',
        new_value: { success: false, reason: 'too-short' }
      })
    ])
    expect(JSON.stringify(writeExecute.mock.calls)).not.toContain('new-password')
    expect(JSON.stringify(writeExecute.mock.calls)).not.toContain('bad-old')
  })

  test('platform identity disables local password and user mutation handlers', async () => {
    vi.stubEnv('VARLENS_AUTH_MODE', 'platform')
    const { deps, reply } = makeDeps()
    deps.authService.changePassword = vi.fn()
    deps.authService.resetPassword = vi.fn()
    deps.authService.deactivateUser = vi.fn()
    const { overrides } = buildDispatcher(deps)
    const request = {
      session: {
        user: { id: 1, username: 'admin', role: 'admin', passwordChangedAt: null }
      }
    }

    for (const action of [
      'auth:changePassword',
      'auth:createUser',
      'auth:deactivateUser',
      'auth:reactivateUser',
      'auth:setRole',
      'auth:resetPassword'
    ]) {
      const result = await overrides[action].handle([], request as never, reply as never, deps)
      expect(result).toMatchObject({ success: false, error: 'platform-auth-required' })
    }

    expect(deps.authService.changePassword).not.toHaveBeenCalled()
    expect(deps.authService.resetPassword).not.toHaveBeenCalled()
    expect(deps.authService.deactivateUser).not.toHaveBeenCalled()
  })

  test('auth.resetPassword and auth.deactivateUser record admin actions without new passwords', async () => {
    const { deps, reply, writeExecute } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = {
      session: {
        user: { id: 1, username: 'admin', role: 'admin', passwordChangedAt: null }
      }
    }

    await overrides['auth:resetPassword'].handle(
      ['analyst', 'temporary-secret'],
      request as never,
      reply as never,
      deps
    )
    await overrides['auth:deactivateUser'].handle(
      ['analyst'],
      request as never,
      reply as never,
      deps
    )

    expect(deps.authService.resetPassword).toHaveBeenCalledWith('analyst', 'temporary-secret')
    expect(reply.code).toHaveBeenCalledWith(202)
    expect(deps.authService.deactivateUser).toHaveBeenCalledWith('analyst')
    expect(writeExecute).toHaveBeenCalledWith({
      type: 'audit:append',
      params: [
        expect.objectContaining({
          action_type: 'auth_password_reset',
          entity_key: 'analyst',
          user_name: 'admin',
          new_value: { success: true }
        })
      ]
    })
    expect(writeExecute).toHaveBeenCalledWith({
      type: 'audit:append',
      params: [
        expect.objectContaining({
          action_type: 'auth_user_deactivate',
          entity_key: 'analyst',
          user_name: 'admin',
          new_value: { success: true }
        })
      ]
    })
    expect(JSON.stringify(writeExecute.mock.calls)).not.toContain('temporary-secret')
  })

  test('auth.resetPassword answers an unknown user exactly like a known one, but audits the failure', async () => {
    const { UserAdminError } = await import('../../src/web/auth/postgres-user-admin')
    const request = {
      session: { user: { id: 1, username: 'admin', role: 'admin', passwordChangedAt: null } }
    }

    const known = makeDeps()
    const knownResult = await buildDispatcher(known.deps).overrides['auth:resetPassword'].handle(
      ['analyst', 'temporary-secret'],
      request as never,
      known.reply as never,
      known.deps
    )

    const unknown = makeDeps()
    unknown.deps.authService.resetPassword = vi.fn(async () => {
      throw new UserAdminError('user-not-found', 'User not found: ghost')
    })
    const unknownResult = await buildDispatcher(unknown.deps).overrides[
      'auth:resetPassword'
    ].handle(['ghost', 'temporary-secret'], request as never, unknown.reply as never, unknown.deps)

    // No enumeration: identical status and body.
    expect(unknownResult).toEqual(knownResult)
    expect(unknownResult).toEqual({ accepted: true })
    expect(unknown.reply.code.mock.calls).toEqual(known.reply.code.mock.calls)
    expect(unknown.reply.code).toHaveBeenCalledWith(202)

    // No pretending: the trail says the reset did not happen.
    expect(unknown.writeExecute).toHaveBeenCalledWith({
      type: 'audit:append',
      params: [
        expect.objectContaining({
          action_type: 'auth_password_reset',
          entity_key: 'ghost',
          user_name: 'admin',
          new_value: { success: false, reason: 'user-not-found' }
        })
      ]
    })
  })

  test('auth.resetPassword still surfaces password-policy errors', async () => {
    const { PasswordPolicyError } = await import('../../src/web/auth/PostgresWebAuthService')
    const { deps, reply } = makeDeps()
    deps.authService.resetPassword = vi.fn(async () => {
      throw new PasswordPolicyError('too-short', 'New password must be at least 12 characters.')
    })
    const result = await buildDispatcher(deps).overrides['auth:resetPassword'].handle(
      ['analyst', 'temporary-secret'],
      { session: { user: { id: 1, username: 'admin', role: 'admin' } } } as never,
      reply as never,
      deps
    )
    expect(reply.code).toHaveBeenCalledWith(422)
    expect(result).toMatchObject({ error: 'too-short' })
  })

  test('import.start rejects raw server paths in production web mode', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const { deps, importSingleFile, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: {} }

      const result = await overrides['import:start'].handle(
        ['/tmp/input.vcf', 'Case A'],
        request as never,
        reply as never,
        deps
      )

      expect(reply.code).toHaveBeenCalledWith(403)
      expect(result).toMatchObject({ error: 'server-path-import-disabled' })
      expect(importSingleFile).not.toHaveBeenCalled()
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
    }
  })

  test('import.start rejects raw server paths even in test mode with the legacy allow flag', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevAllow = process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT
    process.env.NODE_ENV = 'test'
    process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT = '1'
    try {
      const { deps, importSingleFile, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const result = await overrides['import:start'].handle(
        ['/tmp/input.vcf', 'Case A'],
        request as never,
        reply as never,
        deps
      )

      expect(reply.code).toHaveBeenCalledWith(403)
      expect(result).toMatchObject({ error: 'server-path-import-disabled' })
      expect(importSingleFile).not.toHaveBeenCalled()
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevAllow === undefined) delete process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT
      else process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT = prevAllow
    }
  })

  test('batch import zip extraction rejects raw server paths in production web mode', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const { deps, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)

      const result = await overrides['batch-import:extractZip'].handle(
        ['/tmp/input.zip'],
        {} as never,
        reply as never,
        deps
      )

      expect(reply.code).toHaveBeenCalledWith(403)
      expect(result).toMatchObject({ error: 'server-path-import-disabled' })
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
    }
  })

  test('batch import zip extraction rejects raw server paths even with the legacy allow flag', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevAllow = process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT
    process.env.NODE_ENV = 'test'
    process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT = '1'
    try {
      const { deps, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)

      const result = await overrides['batch-import:extractZip'].handle(
        ['/tmp/input.zip'],
        {} as never,
        reply as never,
        deps
      )

      expect(reply.code).toHaveBeenCalledWith(403)
      expect(result).toMatchObject({ error: 'server-path-import-disabled' })
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevAllow === undefined) delete process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT
      else process.env.VARLENS_WEB_ALLOW_SERVER_PATH_IMPORT = prevAllow
    }
  })

  test('batch import zip extraction accepts web upload refs and returns web upload refs', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-zip-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const zipPath = join(tempDir, 'batch.zip')
      await writeFile(zipPath, Buffer.from(ZIP_WITH_ONE_JSON_BASE64, 'base64'))
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'batch.zip',
        sourcePath: zipPath
      })

      const { deps, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const result = (await overrides['batch-import:extractZip'].handle(
        [upload.ref],
        request as never,
        reply as never,
        deps
      )) as { files: string[]; errors: string[]; extractionId: string }

      expect(reply.code).not.toHaveBeenCalledWith(403)
      expect(result.errors).toEqual([])
      expect(result.files).toHaveLength(1)
      expect(result.files[0]).toMatch(/^web-upload:/)
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('batch-import.start resolves web upload refs and runs through JobRunner-backed import logic', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-batch-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'Case B.json')
      await writeFile(sourcePath, '{}')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'Case B.json',
        sourcePath
      })
      const knownBatchJobs = new Set(jobRunner.list({ kind: 'import_batch' }).map((job) => job.id))
      const { deps, importSingleFile, reply } = makeDeps()
      importSingleFile.mockImplementationOnce(async (params) => {
        params.onProgress?.({ phase: 'parsing', count: 1, elapsed: 3, skipped: 0 })
        return {
          caseId: 12,
          variantCount: 4,
          skipped: 0,
          errors: [],
          elapsed: 15
        }
      })
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const { accepted, result: batchResult } = await startBatchAndAwaitResult(
        overrides,
        [[upload.ref], 'skip', undefined, 'web-run-1'],
        request,
        reply,
        deps
      )
      expect(accepted).toMatchObject({ accepted: true, runId: 'web-run-1' })
      const result = batchResult as {
        succeeded: number
        failed: number
        skipped: number
        details: Array<{ filePath: string; fileName: string; caseName: string; status: string }>
      }

      expect(reply.code).not.toHaveBeenCalled()
      expect(importSingleFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: upload.storedPath,
          caseName: 'Case B'
        })
      )
      expect(result).toMatchObject({
        succeeded: 1,
        failed: 0,
        skipped: 0,
        details: [
          {
            filePath: upload.ref,
            fileName: 'Case B.json',
            caseName: 'Case B',
            status: 'success',
            variantCount: 4
          }
        ]
      })
      expect(deps.events.publish).toHaveBeenCalledWith(7, 'batch-import:progress', {
        runId: 'web-run-1',
        currentIndex: 0,
        totalFiles: 1,
        currentFileName: 'Case B.json',
        // The only file is still running: nothing is finished yet.
        overallPercent: 0,
        completedFiles: 0,
        inFlight: [{ index: 0, fileName: 'Case B.json', phase: 'parsing', count: 1 }],
        fileProgress: { phase: 'parsing', count: 1, elapsed: 3, skipped: 0 }
      })
      // A batch keeps the cohort summary valid file by file, so it never
      // announces a stale summary; each finished file is announced instead.
      expect(deps.events.publish).not.toHaveBeenCalledWith(
        7,
        'cohort:summaryRebuilt',
        expect.anything()
      )
      expect(deps.events.publish).toHaveBeenCalledWith(
        7,
        'batch-import:fileComplete',
        expect.objectContaining({
          runId: 'web-run-1',
          index: 0,
          totalFiles: 1,
          fileName: 'Case B.json',
          status: 'success'
        })
      )
      expect(deps.events.publish).toHaveBeenCalledWith(7, 'batch-import:complete', {
        ...result,
        runId: 'web-run-1'
      })

      const newBatchJobs = jobRunner
        .list({ kind: 'import_batch' })
        .filter((job) => !knownBatchJobs.has(job.id))
      expect(newBatchJobs).toHaveLength(1)
      const newBatchJob = newBatchJobs[0]
      expect(newBatchJob).toBeDefined()
      if (newBatchJob === undefined) throw new Error('expected batch job to be tracked')
      expect(newBatchJob).toMatchObject({ kind: 'import_batch', status: 'completed' })
      // Job params never carry staged server paths (they reach the browser
      // through jobs:list); the files are counted instead.
      expect(newBatchJob.params).toEqual({
        fileCount: 1,
        duplicateStrategy: 'skip',
        runId: 'web-run-1'
      })
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('batch-import.start renders serializable import errors as user messages', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-batch-error-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'SAMPLE.json')
      await writeFile(sourcePath, '{}')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'SAMPLE.json',
        sourcePath
      })
      const { deps, importSingleFile, reply } = makeDeps()
      importSingleFile.mockRejectedValueOnce({
        code: ErrorCode.UNIQUE_CONSTRAINT,
        message: "case 'SAMPLE' already exists",
        userMessage: "case 'SAMPLE' already exists"
      })
      const { overrides } = buildDispatcher(deps)
      const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
      const request = { log, session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const { accepted, result: batchResult } = await startBatchAndAwaitResult(
        overrides,
        [[upload.ref], 'overwrite', undefined, 'web-error-run'],
        request,
        reply,
        deps
      )
      expect(accepted).toMatchObject({ accepted: true, runId: 'web-error-run' })
      const result = batchResult as {
        succeeded: number
        failed: number
        details: Array<{ status: string; error?: string }>
      }

      expect(reply.code).not.toHaveBeenCalled()
      expect(result.succeeded).toBe(0)
      expect(result.failed).toBe(1)
      expect(result.details).toMatchObject([
        {
          status: 'failed',
          error: "case 'SAMPLE' already exists"
        }
      ])
      expect(result.details[0]?.error).not.toBe('[object Object]')
      expect(deps.events.publish).toHaveBeenCalledWith(7, 'batch-import:complete', {
        ...result,
        runId: 'web-error-run'
      })
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('batch-import.start skips duplicate case names that appear within the same web batch', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-batch-dupes-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const firstPath = join(tempDir, 'first.json')
      const secondPath = join(tempDir, 'second.json')
      await writeFile(firstPath, '{}')
      await writeFile(secondPath, '{}')
      const firstUpload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'Case B.json',
        sourcePath: firstPath
      })
      const secondUpload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'Case B.json',
        sourcePath: secondPath
      })
      const { deps, importSingleFile, reply } = makeDeps()
      importSingleFile.mockResolvedValueOnce({
        caseId: 12,
        variantCount: 4,
        skipped: 0,
        errors: [],
        elapsed: 15
      })
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const { result: batchResult } = await startBatchAndAwaitResult(
        overrides,
        [[firstUpload.ref, secondUpload.ref], 'skip', undefined, 'web-dupe-run'],
        request,
        reply,
        deps
      )
      const result = batchResult as {
        succeeded: number
        failed: number
        skipped: number
        details: Array<{ filePath: string; fileName: string; caseName: string; status: string }>
      }

      expect(reply.code).not.toHaveBeenCalled()
      expect(importSingleFile).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({
        succeeded: 1,
        failed: 0,
        skipped: 1,
        details: [
          {
            filePath: firstUpload.ref,
            fileName: 'Case B.json',
            caseName: 'Case B',
            status: 'success'
          },
          {
            filePath: secondUpload.ref,
            fileName: 'Case B.json',
            caseName: 'Case B',
            status: 'skipped'
          }
        ]
      })
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('batch-import.checkDuplicates reports missing web upload refs as upload-not-found', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

    const result = await overrides['batch-import:checkDuplicates'].handle(
      [['web-upload:missing/Case B.json']],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(404)
    expect(result).toEqual({
      error: 'upload-not-found',
      message: 'Uploaded file is no longer available'
    })
  })

  test('batch-import.start reports missing web upload refs as upload-not-found', async () => {
    const { deps, importSingleFile, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

    const result = await overrides['batch-import:start'].handle(
      [['web-upload:missing/Case B.json'], 'skip', undefined, 'web-missing-run'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(404)
    expect(result).toEqual({
      error: 'upload-not-found',
      message: 'Uploaded file is no longer available'
    })
    expect(importSingleFile).not.toHaveBeenCalled()
  })

  test('batch-import.start rejects a missing run id before starting work', async () => {
    const { deps, importSingleFile, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

    const result = await overrides['batch-import:start'].handle(
      [[], 'skip'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(400)
    expect(result).toEqual({ error: 'invalid-run-id', message: 'runId is invalid' })
    expect(importSingleFile).not.toHaveBeenCalled()
  })

  test('batch-import.start rejects an unknown fallback genome build before starting work', async () => {
    const { deps, importSingleFile, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

    const result = await overrides['batch-import:start'].handle(
      [[], 'skip', undefined, 'run-build', 'hg99'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(400)
    expect(result).toEqual({
      error: 'invalid-genome-build',
      message: 'fallbackGenomeBuild is invalid'
    })
    expect(importSingleFile).not.toHaveBeenCalled()
  })

  test.each([
    ['import:start', ['web-upload:x', 'Case A', { genomeBuild: 'hg38' }]],
    [
      'import:startMultiFile',
      ['Case A', [{ filePath: 'web-upload:x', variantType: 'snv' }], { genomeBuild: 'hg38' }]
    ]
  ])('%s rejects an unknown genome build at the trust boundary', async (route, args) => {
    const { deps, importSingleFile, importMultiFile, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

    const result = await overrides[route].handle(args, request as never, reply as never, deps)

    expect(reply.code).toHaveBeenCalledWith(400)
    expect(result).toEqual({ error: 'invalid-genome-build', message: 'genomeBuild is invalid' })
    expect(importSingleFile).not.toHaveBeenCalled()
    expect(importMultiFile).not.toHaveBeenCalled()
  })

  test('import.start routes a staged browser upload through shared import logic', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-import-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'input.vcf')
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath
      })
      const { deps, importSingleFile, reply } = makeDeps()
      deps.metrics = new AppMetrics({ app: 'varlens', environment: 'dev' })
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const { result } = await startImportAndAwaitResult(
        'import:start',
        overrides,
        [upload.ref, 'Case A', { genomeBuild: 'GRCh38' }],
        request,
        reply,
        deps
      )

      expect(reply.code).not.toHaveBeenCalled()
      expect(result).toMatchObject({ caseId: 11, variantCount: 2 })
      // Counted when it ended, not when it was accepted.
      expect(deps.metrics.metricsText()).toMatch(/operation="import",result="success"\} 1/)
      expect(importSingleFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: upload.storedPath,
          caseName: 'Case A',
          vcfOptions: { genomeBuild: 'GRCh38', selectedSample: undefined }
        })
      )
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('import.start publishes web progress events to the session user', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-import-progress-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'input.vcf')
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath
      })
      const { deps, importSingleFile, reply } = makeDeps()
      importSingleFile.mockImplementationOnce(async (params) => {
        params.onProgress?.({ phase: 'parsing', count: 5 })
        return {
          caseId: 11,
          variantCount: 2,
          skipped: 0,
          errors: [],
          elapsed: 12
        }
      })
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }
      await startImportAndAwaitResult(
        'import:start',
        overrides,
        [upload.ref, 'Case A'],
        request,
        reply,
        deps
      )

      expect(deps.events.publish).toHaveBeenCalledWith(7, 'import:progress', {
        phase: 'parsing',
        count: 5
      })
      expect(deps.events.publish).toHaveBeenCalledWith(undefined, 'cohort:summaryRebuilt', {
        is_stale: true
      })
      expect(deps.events.publish).toHaveBeenCalledWith(undefined, 'cohort:summaryRebuilt', {
        is_stale: false
      })
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('import.start refuses admission and does not publish is_stale: true when import in progress', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-import-refuse-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'input.vcf')
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath
      })
      const { deps, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }
      const { withActiveImportOperation } = await import('../../src/main/ipc/handlers/import-logic')

      await withActiveImportOperation(
        () => {},
        async () => {
          await expect(
            overrides['import:start'].handle(
              [upload.ref, 'Case A'],
              request as never,
              reply as never,
              deps
            )
          ).rejects.toThrow(/already in progress/i)
        }
      )

      expect(deps.events.publish).not.toHaveBeenCalledWith(
        undefined,
        'cohort:summaryRebuilt',
        expect.anything()
      )
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('import.startMultiFile normalizes valid object filter payloads for import logic', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-multifile-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'input.vcf')
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath
      })
      const { deps, importMultiFile, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      await startImportAndAwaitResult(
        'import:startMultiFile',
        overrides,
        [
          'Case A',
          [
            {
              filePath: upload.ref,
              variantType: 'snv',
              caller: 42,
              annotationFormat: null
            }
          ],
          { genomeBuild: 'GRCh38' },
          { bedPadding: 10, passOnly: true, minQual: 30, minGq: null }
        ],
        request,
        reply,
        deps
      )

      expect(reply.code).not.toHaveBeenCalled()
      expect(importMultiFile).toHaveBeenCalledWith(
        expect.objectContaining({
          caseName: 'Case A',
          files: [
            {
              filePath: upload.storedPath,
              variantType: 'snv',
              caller: null,
              annotationFormat: null
            }
          ],
          vcfOptions: { genomeBuild: 'GRCh38', selectedSample: undefined },
          filters: expect.objectContaining({
            bedPadding: 10,
            passOnly: true,
            minQual: 30,
            minGq: null
          })
        })
      )
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('import.startMultiFile rejects a raw absolute BED filter server path', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-bed-authority-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'input.vcf')
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath
      })
      const { deps, importMultiFile, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const result = await overrides['import:startMultiFile'].handle(
        [
          'Case A',
          [{ filePath: upload.ref, variantType: 'snv', caller: null, annotationFormat: null }],
          { genomeBuild: 'GRCh38' },
          { bedFile: '/etc/passwd', bedPadding: 10 }
        ],
        request as never,
        reply as never,
        deps
      )

      expect(reply.code).toHaveBeenCalledWith(403)
      expect(result).toEqual({
        error: 'server-path-import-disabled',
        message: 'Server-path import is disabled in web mode. Use browser upload refs instead.'
      })
      expect(importMultiFile).not.toHaveBeenCalled()
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('import.startMultiFile resolves a user-scoped BED filter upload ref', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-bed-upload-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const vcfPath = join(tempDir, 'input.vcf')
      const bedPath = join(tempDir, 'filter.bed')
      await writeFile(vcfPath, '##fileformat=VCFv4.2\n')
      await writeFile(bedPath, 'chr1\t0\t10\n')
      const vcfUpload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath: vcfPath
      })
      const bedUpload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'filter.bed',
        sourcePath: bedPath
      })
      const { deps, importMultiFile, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      await startImportAndAwaitResult(
        'import:startMultiFile',
        overrides,
        [
          'Case A',
          [{ filePath: vcfUpload.ref, variantType: 'snv', caller: null, annotationFormat: null }],
          { genomeBuild: 'GRCh38' },
          { bedFile: bedUpload.ref, bedPadding: 10 }
        ],
        request,
        reply,
        deps
      )

      expect(reply.code).not.toHaveBeenCalled()
      expect(importMultiFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({ bedFilePath: bedUpload.storedPath, bedPadding: 10 })
        })
      )
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('import.startMultiFile rejects malformed filter payloads before import logic', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-multifile-invalid-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'input.vcf')
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath
      })
      const { deps, importMultiFile, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      const result = await overrides['import:startMultiFile'].handle(
        [
          'Case A',
          [
            {
              filePath: upload.ref,
              variantType: 'snv',
              caller: 'caller',
              annotationFormat: null
            }
          ],
          { genomeBuild: 'GRCh38' },
          { minQual: '30', passOnly: 'true' }
        ],
        request as never,
        reply as never,
        deps
      )

      expect(reply.code).toHaveBeenCalledWith(400)
      expect(result).toEqual({
        error: 'invalid-filters',
        message: 'filters must match the import filter schema'
      })
      expect(importMultiFile).not.toHaveBeenCalled()
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('import.startMultiFile treats null filter payloads as absent', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevRecoveryDir = process.env.VARLENS_RECOVERY_KEY_DIR
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-web-multifile-null-'))
    process.env.NODE_ENV = 'production'
    process.env.VARLENS_RECOVERY_KEY_DIR = tempDir
    try {
      const sourcePath = join(tempDir, 'input.vcf')
      await writeFile(sourcePath, '##fileformat=VCFv4.2\n')
      const upload = await stageExistingFileUpload({
        userId: 7,
        originalName: 'input.vcf',
        sourcePath
      })
      const { deps, importMultiFile, reply } = makeDeps()
      const { overrides } = buildDispatcher(deps)
      const request = { session: { user: { id: 7, username: 'admin', role: 'admin' } } }

      await startImportAndAwaitResult(
        'import:startMultiFile',
        overrides,
        [
          'Case A',
          [
            {
              filePath: upload.ref,
              variantType: 'snv',
              caller: 'caller',
              annotationFormat: null
            }
          ],
          { genomeBuild: 'GRCh38' },
          null
        ],
        request,
        reply,
        deps
      )

      expect(reply.code).not.toHaveBeenCalled()
      expect(importMultiFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filters: undefined
        })
      )
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevRecoveryDir === undefined) delete process.env.VARLENS_RECOVERY_KEY_DIR
      else process.env.VARLENS_RECOVERY_KEY_DIR = prevRecoveryDir
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  test('auth.listUsers requires an admin session and calls the auth service', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    const result = await overrides['auth:listUsers'].handle(
      [],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).not.toHaveBeenCalled()
    expect(result).toEqual([{ id: 1, username: 'admin', role: 'admin' }])
    expect(deps.authService.listUsers).toHaveBeenCalledTimes(1)
  })

  test('auth.createUser rejects non-admin sessions at the web boundary', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 2, username: 'user', role: 'user' } } }

    const result = await overrides['auth:createUser'].handle(
      ['analyst', 'Analyst', 'temporary-password'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(403)
    expect(result).toEqual({ error: 'admin-required' })
    expect(deps.authService.createUser).not.toHaveBeenCalled()
  })

  test('auth.createUser creates the account for admins and audits the action', async () => {
    const { deps, reply, writeExecute } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    const result = await overrides['auth:createUser'].handle(
      ['analyst', 'Analyst', 'temporary-password'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).not.toHaveBeenCalled()
    expect(result).toBeUndefined()
    expect(deps.authService.createUser).toHaveBeenCalledWith(
      'analyst',
      'Analyst',
      'temporary-password',
      'admin',
      'viewer'
    )
    const audit = writeExecute.mock.calls.map(
      ([task]) => task as { type: string; params: unknown[] }
    )
    expect(audit).toContainEqual(
      expect.objectContaining({
        type: 'audit:append',
        params: [
          expect.objectContaining({
            action_type: 'api_write',
            entity_type: 'user_account',
            entity_key: 'analyst',
            user_name: 'admin'
          })
        ]
      })
    )
    expect(JSON.stringify(audit)).not.toContain('temporary-password')
  })

  test('auth.createUser accepts an explicit role and rejects unknown roles', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    await overrides['auth:createUser'].handle(
      ['ana', 'Ana', 'temporary-password', 'analyst'],
      request as never,
      reply as never,
      deps
    )
    expect(deps.authService.createUser).toHaveBeenCalledWith(
      'ana',
      'Ana',
      'temporary-password',
      'admin',
      'analyst'
    )

    const invalid = await overrides['auth:createUser'].handle(
      ['eve', 'Eve', 'temporary-password', 'root'],
      request as never,
      reply as never,
      deps
    )
    expect(reply.code).toHaveBeenLastCalledWith(400)
    expect(invalid).toMatchObject({ error: 'invalid-user-payload' })
  })

  test('auth.createUser maps a duplicate username to 409', async () => {
    const { deps, reply } = makeDeps()
    deps.authService.createUser = vi.fn(async () => {
      throw Object.assign(new Error('duplicate key'), { code: '23505' })
    })
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    const result = await overrides['auth:createUser'].handle(
      ['admin', 'Dup', 'temporary-password'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(409)
    expect(result).toMatchObject({ error: 'username-taken' })
  })

  test('auth.setRole changes another user role and refuses self-changes', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    await overrides['auth:setRole'].handle(
      ['analyst', 'admin'],
      request as never,
      reply as never,
      deps
    )
    expect(deps.authService.setRole).toHaveBeenCalledWith('analyst', 'admin')

    const self = await overrides['auth:setRole'].handle(
      ['admin', 'analyst'],
      request as never,
      reply as never,
      deps
    )
    expect(reply.code).toHaveBeenCalledWith(400)
    expect(self).toMatchObject({ error: 'cannot-change-own-role' })
    expect(deps.authService.setRole).toHaveBeenCalledTimes(1)
  })

  test('auth.setRole rejects unknown roles and maps last-admin protection to 409', async () => {
    const { deps, reply } = makeDeps()
    const { UserAdminError } = await import('../../src/web/auth/postgres-user-admin')
    deps.authService.setRole = vi.fn(async () => {
      throw new UserAdminError('last-admin', 'Cannot demote the last active admin')
    })
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    const invalid = await overrides['auth:setRole'].handle(
      ['analyst', 'superuser'],
      request as never,
      reply as never,
      deps
    )
    expect(invalid).toMatchObject({ error: 'invalid-role' })
    expect(deps.authService.setRole).not.toHaveBeenCalled()

    const lastAdmin = await overrides['auth:setRole'].handle(
      ['other-admin', 'analyst'],
      request as never,
      reply as never,
      deps
    )
    expect(reply.code).toHaveBeenLastCalledWith(409)
    expect(lastAdmin).toMatchObject({ error: 'last-admin' })
  })

  test('auth.reactivateUser re-enables an account for admins only', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)

    const denied = await overrides['auth:reactivateUser'].handle(
      ['analyst'],
      { session: { user: { id: 2, username: 'user', role: 'user' } } } as never,
      reply as never,
      deps
    )
    expect(denied).toEqual({ error: 'admin-required' })

    await overrides['auth:reactivateUser'].handle(
      ['analyst'],
      { session: { user: { id: 1, username: 'admin', role: 'admin' } } } as never,
      reply as never,
      deps
    )
    expect(deps.authService.reactivateUser).toHaveBeenCalledWith('analyst')
  })

  test('auth.deactivateUser rejects self-deactivation before calling the auth service', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    const result = await overrides['auth:deactivateUser'].handle(
      ['admin'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(400)
    expect(result).toMatchObject({ error: 'cannot-deactivate-self' })
    expect(deps.authService.deactivateUser).not.toHaveBeenCalled()
  })

  test('auth.resetPassword rejects self-reset before calling the auth service', async () => {
    const { deps, reply } = makeDeps()
    const { overrides } = buildDispatcher(deps)
    const request = { session: { user: { id: 1, username: 'admin', role: 'admin' } } }

    const result = await overrides['auth:resetPassword'].handle(
      ['admin', 'temporary-password'],
      request as never,
      reply as never,
      deps
    )

    expect(reply.code).toHaveBeenCalledWith(400)
    expect(result).toMatchObject({ error: 'cannot-reset-self' })
    expect(deps.authService.resetPassword).not.toHaveBeenCalled()
  })
})
