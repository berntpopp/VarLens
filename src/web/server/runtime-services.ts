/**
 * Process-lifetime services the web server owns on top of the storage
 * session: the batched read-audit writer and the background job runners.
 *
 * Kept out of server.ts so the bootstrap stays readable. `close()` is called
 * from the Fastify onClose hook BEFORE the storage session (and its pool)
 * closes: pending audit rows are flushed on SIGTERM/SIGINT once the jobs have
 * stopped. `stopWork()` runs earlier (preClose): Fastify reaches onClose only
 * when every request has ended, and an event stream holds its request open.
 */
import type { Pool } from 'pg'

import { PostgresAuditLogRepository } from '../../main/storage/postgres/PostgresAuditLogRepository'
import { PostgresCaseLifecycleRepository } from '../../main/storage/postgres/PostgresCaseLifecycleRepository'
import type { JobRunner } from '../../main/services/jobs/JobRunner'
import { jobRunner } from '../../main/services/jobs/runner'
import { cancelImport } from '../../main/ipc/handlers/import-logic'
import { AuditBuffer, resolveAuditBufferSettings } from './audit-buffer'
import type { WebEventHub } from './events'
import { PostgresCaseDeleteJobs } from './jobs/case-delete-jobs'
import { WebJobRegistry } from './jobs/web-job-registry'
import { announceStoredCase } from './case-events'
import { WEB_EVENT_COHORT_SUMMARY_REBUILT } from './web-event-types'
import { allRunsEnded } from './web-runs'

export const CASE_DELETE_BATCH_SIZE_ENV = 'VARLENS_PG_DELETE_BATCH_SIZE'
const DEFAULT_CASE_DELETE_BATCH_SIZE = 5000
const JOB_STOP_TIMEOUT_MS = 3000

export interface RuntimeLogger {
  info: (obj: object, msg?: string) => void
  warn: (obj: object, msg?: string) => void
  error: (obj: object, msg?: string) => void
}

export interface WebRuntimeServices {
  auditBuffer: AuditBuffer | undefined
  jobs: { runner: JobRunner; caseDelete: PostgresCaseDeleteJobs; registry: WebJobRegistry }
  /** Re-queue work interrupted by a previous shutdown/crash (fire-and-forget). */
  resumeInterruptedWork: () => void
  /** Tell running jobs to stop, without waiting for them. */
  stopWork: () => void
  close: () => Promise<void>
}

export function resolveCaseDeleteBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[CASE_DELETE_BATCH_SIZE_ENV]
  if (raw === undefined || raw.trim() === '') return DEFAULT_CASE_DELETE_BATCH_SIZE
  const value = Number(raw.trim())
  if (!Number.isInteger(value) || value < 100 || value > 100_000) {
    throw new Error(`${CASE_DELETE_BATCH_SIZE_ENV} must be an integer between 100 and 100000`)
  }
  return value
}

export function createWebRuntimeServices(options: {
  pool: Pool
  schema: string
  events: WebEventHub
  logger: RuntimeLogger
  env?: NodeJS.ProcessEnv
  /** Defaults to the process-wide runner shared with import/export logic. */
  runner?: JobRunner
}): WebRuntimeServices {
  const env = options.env ?? process.env
  const settings = resolveAuditBufferSettings(env)
  const auditRepository = new PostgresAuditLogRepository(options.pool, options.schema)
  const auditBuffer =
    settings === null
      ? undefined
      : new AuditBuffer({
          sink: (rows) => auditRepository.appendMany(rows),
          flushIntervalMs: settings.flushIntervalMs,
          maxBatchSize: settings.maxBatchSize,
          logger: options.logger
        })

  // The process-wide JobRunner: imports (PostgresImportExecutor), batch
  // imports, exports and case deletes all enqueue on it, so `jobs:*` sees every
  // job and single-flight rules match the desktop main process (track 5a).
  // The registry adds owners, per-user visibility and `jobs:changed` pushes.
  const runner = options.runner ?? jobRunner
  const registry = new WebJobRegistry(runner, options.events)
  const staleAnnounced = new Set<string>()
  let resuming: Promise<void> = Promise.resolve()
  const caseDelete = new PostgresCaseDeleteJobs({
    lifecycle: new PostgresCaseLifecycleRepository(options.pool, options.schema),
    runner,
    logger: options.logger,
    batchSize: resolveCaseDeleteBatchSize(env),
    onCaseHidden: (caseId) => announceStoredCase(options.events, caseId),
    onJobChanged: (job) => {
      // `jobs:changed` itself is pushed by the registry (owner + admins).
      // Cases are shared: every open cohort view refreshes, as after an import.
      if (job.status === 'running' && !staleAnnounced.has(job.id)) {
        staleAnnounced.add(job.id)
        options.events.publish(undefined, WEB_EVENT_COHORT_SUMMARY_REBUILT, { is_stale: true })
      } else if (['completed', 'cancelled', 'failed'].includes(job.status)) {
        // Also when it failed: some of its cases may be gone, and each of those
        // took its share out of the summary in the same transaction.
        staleAnnounced.delete(job.id)
        options.events.publish(undefined, WEB_EVENT_COHORT_SUMMARY_REBUILT, { is_stale: false })
      }
    }
  })

  return {
    auditBuffer,
    jobs: { runner, caseDelete, registry },
    resumeInterruptedWork() {
      // Tracked so close() never ends the pool under an in-flight lookup.
      resuming = caseDelete.resumePending().then(
        (handle) => {
          handle?.result.catch(() => undefined)
        },
        (err: unknown) => {
          options.logger.error({ event: 'case-delete', action: 'resume-failed', err })
        }
      )
    },
    stopWork() {
      // Case deletes stop between batches (the next boot resumes them);
      // `runner.cancel` would let them finish the current case first.
      caseDelete.interrupt()
      for (const job of runner.list({ status: 'running' })) {
        if (job.kind !== 'case_delete') void runner.cancel(job.id)
      }
      cancelImport()
    },
    async close() {
      // First what is already there: a job that is slow to stop must not cost it.
      await auditBuffer?.flush()
      await resuming
      await caseDelete.close()
      await runner.waitForIdle(JOB_STOP_TIMEOUT_MS)
      const unfinished = await allRunsEnded(JOB_STOP_TIMEOUT_MS)
      if (unfinished.length > 0) {
        options.logger.error(
          { event: 'shutdown', runs: unfinished },
          'runs did not end before the shutdown, their audit rows may be missing'
        )
      }
      registry.close()
      await auditBuffer?.close()
    }
  }
}
