import type { Pool, PoolClient } from 'pg'

import { parseReplacementCaseName } from '../../../shared/utils/case-name'
import { InvalidParametersError } from '../../ipc/errors'
import { auditActorName } from '../../security/request-context'
import { applyAnnotationFlagsOnCaseDelete } from './cohort-annotation-flags-sql'
import { removeCaseFromGeneSummary } from './cohort-gene-summary-sql'
import { quoteIdentifier } from './identifiers'
import { PostgresAuditLogRepository } from './PostgresAuditLogRepository'
import { liftClientQueryTimeout, runOrDestroy } from './long-running-client'
import {
  PostgresCohortSummaryRepository,
  SCOPED_DEDUPED_AGG_SQL
} from './PostgresCohortSummaryRepository'
import { lockSummaryForWrite } from './cohort-summary-lock'
import { summaryAwaitsRebuild } from './cohort-summary-state-sql'
import { removeCaseFromSummary } from './cohort-summary-representative-sql'

/** The subset of PostgresCohortSummaryRepository this repo drives (test seam). */
type CohortSummaryMaintenance = Pick<PostgresCohortSummaryRepository, 'removeColumnMetas'>

type LifecyclePool = Pick<Pool, 'connect' | 'query'>

export const DEFAULT_CASE_DELETE_BATCH_SIZE = 5000

export type CaseDeletionPhase = 'hiding' | 'purging' | 'finalizing'

export interface CaseDeletionProgress {
  phase: CaseDeletionPhase
  /** Variant rows purged so far (purging phase). */
  done: number
  /** Variant rows the case held when it was hidden, if known. */
  total: number | null
}

export interface HideCaseResult {
  /** 'hidden' = this call hid it; 'resume' = already 'deleting'; 'missing' = no row. */
  state: 'hidden' | 'resume' | 'missing'
  genomeBuild?: string
  variantCount: number
}

export interface CaseDeletionOptions {
  batchSize?: number
  onProgress?: (progress: CaseDeletionProgress) => void
  /** Yield between purge batches so request traffic gets pool connections. */
  pauseBetweenBatchesMs?: number
  /**
   * Checked between purge batches. An aborted deletion leaves the case in
   * 'deleting' (invisible to readers) and is resumed at the next start.
   */
  signal?: AbortSignal
  /**
   * A published replacement imported under a temporary name: it takes `name`
   * in the transaction that hides the deleted case, so a reader never sees
   * neither or both under that name.
   */
  successor?: { id: number; name: string }
}

export type CaseLifecycleStatus = 'ready' | 'importing' | 'deleting'

/** A case that is hidden only while it still is the unswapped replacement of `oldId`. */
interface AbandonedReplacement {
  name: string
  oldId: number
  oldName: string
}

/**
 * statement_timeout for the case-scoped maintenance transaction. It only
 * takes row locks (readers never wait on it), but a WGS-sized case's summary
 * subtraction can exceed the pool's 30 s default.
 */
const MAINTENANCE_STATEMENT_TIMEOUT_MS = 10 * 60 * 1000

export class CaseDeletionInterruptedError extends Error {
  constructor(caseId: number) {
    super(`deletion of case ${caseId} was interrupted; it resumes at the next start`)
    this.name = 'CaseDeletionInterruptedError'
  }
}

const DELETING_NAME_PREFIX = '__deleting__:'

/** The name that a case in `cases_all` had before `hideCase` renamed it. */
export const nameBeforeDeletion = (name: string): string =>
  name.replace(new RegExp(`^${DELETING_NAME_PREFIX}\\d+:`), '')

/**
 * Case deletion without global locks (2026-10 blocking audit, W-1).
 *
 * The old single-transaction delete TRUNCATEd and rebuilt a frequency table
 * (ACCESS EXCLUSIVE, so every web user blocked) and cascade-deleted the whole case in one statement. Now:
 *
 *   1. `hideCase` — ONE short transaction, row locks only: annotation flags,
 *      cohort-summary carrier/het/hom subtraction and zero-carrier cleanup
 *      are scoped to the case's own coordinates; column metas are dropped; the row is renamed (freeing the
 *      UNIQUE name for re-import) and flipped to import_status='deleting'.
 *      The `cases` / `variants` views (migration 0015) hide it from every
 *      reader at commit. The audit row of the deletion is written here too:
 *      without it the case stays, and nothing purges a case that has none.
 *      Doing the summary maths in the same transaction as
 *      the flip keeps a concurrent full summary rebuild (which reads the
 *      views) from double-counting the subtraction.
 *      Cohort frequency needs no maintenance: readers divide by the visible
 *      cases of the build, which no longer include this one.
 *   2. `purgeCaseVariants` — DELETE variants_all in `batchSize` chunks, each
 *      its own short transaction; FK cascades remove transcripts / SV / CNV /
 *      STR / per-case annotation rows per chunk.
 *   3. `finalizeCaseDeletion` — delete the (now small) cases_all row.
 *
 * Steps 2-3 are idempotent, so a crash after step 1 is resumed by
 * `listPendingDeletions()` + `deleteCase()` at the next start.
 */
export class PostgresCaseLifecycleRepository {
  private readonly schemaName: string
  private readonly summary: CohortSummaryMaintenance

  constructor(
    private readonly pool: LifecyclePool,
    private readonly schema: string,
    summary?: CohortSummaryMaintenance
  ) {
    this.schemaName = quoteIdentifier(schema)
    this.summary = summary ?? new PostgresCohortSummaryRepository()
  }

  /** Run (or resume) the full deletion and resolve when the case is gone. */
  async deleteCase(caseId: number, options: CaseDeletionOptions = {}): Promise<void> {
    options.onProgress?.({ phase: 'hiding', done: 0, total: null })
    const hidden = await this.hideCase(caseId, options.successor)
    if (hidden.state === 'missing') return
    await this.completeHiddenDeletion(caseId, hidden, options)
  }

  /** Steps 2-3 for a case already flipped to 'deleting'. */
  async completeHiddenDeletion(
    caseId: number,
    hidden: Pick<HideCaseResult, 'genomeBuild' | 'variantCount'>,
    options: CaseDeletionOptions = {}
  ): Promise<void> {
    const total = hidden.variantCount > 0 ? hidden.variantCount : null
    options.onProgress?.({ phase: 'purging', done: 0, total })
    const purged = await this.purgeCaseVariants(caseId, options, total)
    options.onProgress?.({ phase: 'finalizing', done: purged, total })
    await this.finalizeCaseDeletion(caseId)
  }

  /** Lifecycle status of a case row (including hidden ones), or undefined. */
  async getCaseStatus(caseId: number): Promise<CaseLifecycleStatus | undefined> {
    const result = await this.pool.query<{ import_status: CaseLifecycleStatus }>(
      `SELECT import_status FROM ${this.tbl('cases_all')} WHERE id = $1`,
      [caseId]
    )
    return result.rows[0]?.import_status
  }

  async hideCase(
    caseId: number,
    successor?: CaseDeletionOptions['successor'],
    abandoned?: AbandonedReplacement
  ): Promise<HideCaseResult> {
    const client = await this.pool.connect()
    const restoreQueryTimeout = liftClientQueryTimeout(client)
    let rollbackFailure: Error | undefined
    // Before every COMMIT: the name is free whether the case was hidden now, earlier, or is gone.
    const commit = async (): Promise<void> => {
      if (successor !== undefined) {
        const renamed = await client.query(
          `UPDATE ${this.tbl('cases_all')} SET name = $1 WHERE id = $2 AND import_status = 'ready'`,
          [successor.name, successor.id]
        )
        if (renamed.rowCount !== 1) throw replacementNotReady(caseId, successor.id)
      }
      await client.query('COMMIT')
    }
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL statement_timeout = ${MAINTENANCE_STATEMENT_TIMEOUT_MS}`)
      if (successor !== undefined) {
        // Locked first and before anything is changed: without a published
        // replacement the case must stay (a cancelled import reports case 0).
        const replacement = await client.query<{ import_status: string }>(
          `SELECT import_status FROM ${this.tbl('cases_all')} WHERE id = $1 FOR NO KEY UPDATE`,
          [successor.id]
        )
        if (replacement.rows[0]?.import_status !== 'ready') {
          throw replacementNotReady(caseId, successor.id)
        }
      }
      // NO KEY: this row is held while waiting for the summary lock below, and
      // an annotation save that holds that lock needs the row's key-share lock
      // for its foreign key (lock order: cohort-summary-lock.ts).
      const row = await client.query<{
        genome_build: string
        import_status: string
        variant_count: string | number
      }>(
        `SELECT genome_build, import_status, variant_count
           FROM ${this.tbl('cases_all')} WHERE id = $1 FOR NO KEY UPDATE`,
        [caseId]
      )
      const current = row.rows[0]
      if (current === undefined) {
        await commit()
        return { state: 'missing', variantCount: 0 }
      }
      // Checked under the row lock: a swap that committed meanwhile renamed this case.
      if (abandoned !== undefined && !(await this.isAbandoned(client, caseId, abandoned))) {
        await commit()
        return { state: 'missing', variantCount: 0 }
      }
      const variantCount = Number(current.variant_count ?? 0)
      if (current.import_status === 'deleting') {
        await commit()
        return { state: 'resume', genomeBuild: current.genome_build, variantCount }
      }
      if (current.import_status !== 'ready') {
        throw new InvalidParametersError(
          `case ${caseId} cannot be deleted while import_status=${current.import_status}`,
          'This case is still being imported. Delete it after the import finishes.'
        )
      }

      // One writer of the derived cohort tables at a time; an import that is
      // publishing finishes within seconds, so wait for it rather than fail.
      await client.query('SET LOCAL lock_timeout = 0')
      await lockSummaryForWrite(client, this.schema)
      await this.applyCaseScopedMaintenance(client, caseId)
      await client.query(
        `UPDATE ${this.tbl('cases_all')}
            SET import_status = 'deleting',
                name = $2::text || id::text || ':' || name
          WHERE id = $1`,
        [caseId, DELETING_NAME_PREFIX]
      )
      await this.recordDeletion(client, caseId, successor?.id)
      await commit()
      return { state: 'hidden', genomeBuild: current.genome_build, variantCount }
    } catch (error) {
      rollbackFailure = await runOrDestroy(client, 'ROLLBACK')
      throw error
    } finally {
      restoreQueryTimeout()
      client.release(rollbackFailure)
    }
  }

  async purgeCaseVariants(
    caseId: number,
    options: CaseDeletionOptions = {},
    total: number | null = null
  ): Promise<number> {
    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_CASE_DELETE_BATCH_SIZE)
    let purged = 0
    for (;;) {
      if (options.signal?.aborted === true) throw new CaseDeletionInterruptedError(caseId)
      const result = await this.pool.query(
        `WITH doomed AS (
           SELECT id FROM ${this.tbl('variants_all')} WHERE case_id = $1 LIMIT $2
         )
         DELETE FROM ${this.tbl('variants_all')} v USING doomed d WHERE v.id = d.id`,
        [caseId, batchSize]
      )
      const deleted = result.rowCount ?? 0
      purged += deleted
      if (deleted > 0) options.onProgress?.({ phase: 'purging', done: purged, total })
      if (deleted < batchSize) return purged
      await pause(options.pauseBetweenBatchesMs ?? 0)
    }
  }

  async finalizeCaseDeletion(caseId: number): Promise<void> {
    // Remaining children (metadata, comments, links, column metas) are small;
    // the cascade from this single row is cheap once variants are gone.
    await this.pool.query(
      `DELETE FROM ${this.tbl('cases_all')} WHERE id = $1 AND import_status = 'deleting'`,
      [caseId]
    )
  }

  /** Ids of every visible ('ready') case, oldest first. */
  async listReadyCaseIds(): Promise<number[]> {
    const result = await this.pool.query<{ id: string | number }>(
      `SELECT id FROM ${this.tbl('cases_all')} WHERE import_status = 'ready' ORDER BY id`
    )
    return result.rows.map((row) => Number(row.id))
  }

  /**
   * Hide every published replacement whose overwrite died before its swap: a
   * `ready` case named `<name> (replacing #<id>)` while case `<id>` still
   * exists as `<name>`. The swap hides the old case and renames the
   * replacement in one transaction, so an old case that is still there is the
   * authoritative one. Returns the ids hidden; their rows are purged like any
   * pending deletion.
   */
  async hideAbandonedReplacements(): Promise<number[]> {
    const candidates = await this.pool.query<{ id: string | number; name: string }>(
      `SELECT id, name FROM ${this.tbl('cases_all')}
        WHERE import_status = 'ready' AND name LIKE '% (replacing #%)' ORDER BY id`
    )
    const hidden: number[] = []
    for (const row of candidates.rows) {
      const parsed = parseReplacementCaseName(row.name)
      if (parsed === null) continue
      const caseId = Number(row.id)
      const guard = { name: row.name, oldId: parsed.oldId, oldName: parsed.caseName }
      if ((await this.hideCase(caseId, undefined, guard)).state === 'hidden') hidden.push(caseId)
    }
    return hidden
  }

  /**
   * Case ids left in 'deleting' (crash or shutdown mid-purge), oldest first —
   * after abandoned replacements joined them ({@link hideAbandonedReplacements}):
   * this is the list a restart resumes.
   */
  async listPendingDeletions(): Promise<
    Array<{ caseId: number; genomeBuild: string; variantCount: number }>
  > {
    await this.hideAbandonedReplacements()
    const result = await this.pool.query<{
      id: string | number
      genome_build: string
      variant_count: string | number
    }>(
      `SELECT id, genome_build, variant_count FROM ${this.tbl('cases_all')}
        WHERE import_status = 'deleting' ORDER BY id`
    )
    return result.rows.map((row) => ({
      caseId: Number(row.id),
      genomeBuild: row.genome_build,
      variantCount: Number(row.variant_count ?? 0)
    }))
  }

  /** The user is the one of the running request; none when a restart cleans up. */
  private async recordDeletion(
    client: Pick<PoolClient, 'query'>,
    caseId: number,
    replacementId: number | undefined
  ): Promise<void> {
    const audit = new PostgresAuditLogRepository(client as unknown as Pool, this.schema)
    await audit.append({
      action_type: 'api_write',
      entity_type: 'api_call',
      entity_key: 'cases:delete',
      old_value: null,
      new_value: {
        success: true,
        method: 'cases:delete',
        case_id: caseId,
        replacement_case_id: replacementId
      },
      user_name: auditActorName(),
      metadata: { source: 'case-lifecycle' }
    })
  }

  private async isAbandoned(
    client: Pick<PoolClient, 'query'>,
    caseId: number,
    replacement: AbandonedReplacement
  ): Promise<boolean> {
    const result = await client.query(
      `SELECT 1 FROM ${this.tbl('cases_all')} r
         JOIN ${this.tbl('cases_all')} old
           ON old.id = $3 AND old.name = $4 AND old.import_status <> 'deleting'
        WHERE r.id = $1 AND r.name = $2`,
      [caseId, replacement.name, replacement.oldId, replacement.oldName]
    )
    return result.rows.length === 1
  }

  private async applyCaseScopedMaintenance(
    client: Pick<PoolClient, 'query'>,
    caseId: number
  ): Promise<void> {
    // A summary that waits for its rebuild is left to it: its rows do not
    // hold what this case would subtract (summaryAwaitsRebuild).
    if (!(await summaryAwaitsRebuild({ schema: this.schema, client }))) {
      await this.subtractCaseFromSummaries(client, caseId)
    }

    await this.summary.removeColumnMetas({
      schema: this.schema,
      client: client as unknown as PoolClient,
      caseId
    })
  }

  private async subtractCaseFromSummaries(
    client: Pick<PoolClient, 'query'>,
    caseId: number
  ): Promise<void> {
    // Annotation flags: only coordinates where THIS case carried a per-case
    // annotation can change; the hook excludes the case via v.case_id <> $1.
    await applyAnnotationFlagsOnCaseDelete(client as unknown as Pool, {
      schema: this.schema,
      deletedCaseId: caseId
    })

    // Summary rows: recompute the representative annotation this case held,
    // subtract carrier/het/hom together (one carrier per coordinate per case —
    // symmetric with incrementalAdd), drop the rows that lost their last
    // carrier and keep the unique-variant counter in step. Scoped to this
    // case's coordinates (no full scan).
    const tbl = (t: string): string => this.tbl(t)
    await removeCaseFromSummary({
      schema: this.schema,
      client,
      caseId,
      aggregateCte: SCOPED_DEDUPED_AGG_SQL(tbl)
    })

    // Per-gene aggregates: subtract the case while its rows are still visible.
    await removeCaseFromGeneSummary({ schema: this.schema, client, caseId })
  }

  private tbl(table: string): string {
    return `${this.schemaName}."${table}"`
  }
}

function replacementNotReady(caseId: number, successorId: number): InvalidParametersError {
  return new InvalidParametersError(
    `case ${caseId} is kept: its replacement ${successorId} is not a published case`,
    'The replacement was not imported, so the existing case was kept.'
  )
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => (ms > 0 ? setTimeout(resolve, ms) : setImmediate(resolve)))
}
