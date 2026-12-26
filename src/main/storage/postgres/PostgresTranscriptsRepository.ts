import type { Pool, PoolClient } from 'pg'

import {
  canonicalizeTranscriptSemantics,
  type TranscriptAnnotation,
  type TranscriptInsertRow
} from '../../../shared/types/transcript'
import {
  withGeneLevelAnnotation,
  type GeneLevelAnnotation
} from '../../../shared/utils/transcript-gene-annotation'
import type { ExpectedValues } from '../../../shared/types/expected-values'
import { impactRank } from '../../../shared/config/severity.config'
import { assertExpectedValues } from '../expected-values'
import { addVariantToGeneSummary, beginVariantGeneChange } from './cohort-gene-summary-sql'
import { lockSummaryForWrite, lockSummaryForWriteWithin } from './cohort-summary-lock'
import { recomputeSummaryForVariant } from './cohort-summary-representative-sql'
import { requestSummaryRebuildForVariant } from './cohort-summary-state-sql'
import { textKeySql } from './allele-key-sql'
import { quoteIdentifier } from './identifiers'
import { offerColumnValues } from './postgres-column-meta-cache'
import { toBoolean, toNullableBoolean, toNumber } from './row-values'
import { withTransaction, type TransactionCapablePool } from './transaction'

type QueryablePool = Pick<Pool, 'query'> & Partial<Pick<Pool, 'connect'>>

/** How long a transcript switch waits for the summary write lock before deferring. */
const SUMMARY_LOCK_WAIT_MS = 5_000

const transcriptColumns = `
  id, variant_id, transcript_id, gene_symbol, consequence, func, cdna, aa_change,
  hpo_sim_score, moi, is_selected, is_mane_select, is_canonical
`

export class PostgresTranscriptsRepository {
  private readonly schemaName: string

  private readonly summaryLockWaitMs: number

  private readonly transcriptKey: string

  constructor(
    private readonly pool: QueryablePool,
    private readonly schema: string,
    options: { summaryLockWaitMs?: number } = {}
  ) {
    this.schemaName = quoteIdentifier(schema)
    this.transcriptKey = textKeySql((name) => `${this.schemaName}."${name}"`, 'transcript_id')
    this.summaryLockWaitMs = options.summaryLockWaitMs ?? SUMMARY_LOCK_WAIT_MS
  }

  /**
   * First thing in the transaction, before any row is locked: try to get the
   * summary write lock, for a bounded time. A transcript switch is a user
   * action; it must not queue behind a rebuild or a batch of publications,
   * which can hold the lock for minutes.
   */
  private async lockSummaryBriefly(client: Pick<PoolClient, 'query'>): Promise<boolean> {
    return lockSummaryForWriteWithin(client, this.schema, this.summaryLockWaitMs)
  }

  async list(variantId: number): Promise<TranscriptAnnotation[]> {
    const result = await this.pool.query(
      `SELECT ${transcriptColumns}
         FROM ${this.schemaName}.variant_transcripts
        WHERE variant_id = $1
        ORDER BY is_selected DESC, transcript_id ASC`,
      [variantId]
    )
    return result.rows.map((row) => this.toTranscriptAnnotation(row))
  }

  async switchSelectedTranscript(
    variantId: number,
    transcriptId: string,
    expected?: ExpectedValues
  ): Promise<{ success: true; caseId?: number }> {
    if (this.pool.connect === undefined) {
      throw new Error('Postgres transcript writes require a transaction-capable pool')
    }
    return await withTransaction(this.pool as TransactionCapablePool, async (client) => {
      const summaryLocked = await this.lockSummaryBriefly(client)
      await this.compareSelected(client, variantId, transcriptId, expected)
      await client.query(
        `UPDATE ${this.schemaName}.variant_transcripts SET is_selected = 0 WHERE variant_id = $1`,
        [variantId]
      )
      const selectedRow = await this.selectTranscript(client, variantId, transcriptId)
      const caseId = await this.updateVariantFromSelectedTranscript(
        client,
        variantId,
        selectedRow,
        summaryLocked
      )
      return { success: true, caseId }
    })
  }

  /**
   * Store a transcript the import did not have (from VEP) and select it. The
   * variant's current transcript is kept as a row first, so the switch can be
   * undone, and an existing row is only completed, never overwritten.
   */
  async insertTranscriptAndSwitch(
    variantId: number,
    transcript: TranscriptInsertRow,
    expected?: ExpectedValues
  ): Promise<{ success: true; caseId?: number }> {
    if (this.pool.connect === undefined) {
      throw new Error('Postgres transcript writes require a transaction-capable pool')
    }
    return await withTransaction(this.pool as TransactionCapablePool, async (client) => {
      const summaryLocked = await this.lockSummaryBriefly(client)
      await this.compareSelected(client, variantId, transcript.transcript_id, expected)
      await this.keepCurrentTranscript(client, variantId)
      const row = withGeneLevelAnnotation(
        transcript,
        await this.geneLevelAnnotations(client, variantId)
      )
      await client.query(
        `INSERT INTO ${this.schemaName}.variant_transcripts
           (variant_id, transcript_id, gene_symbol, consequence, func, cdna, aa_change,
            hpo_sim_score, moi, is_selected, is_mane_select, is_canonical)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, NULL, NULL)
         ON CONFLICT (variant_id, ${this.transcriptKey}) DO UPDATE
         SET cdna = COALESCE(variant_transcripts.cdna, EXCLUDED.cdna),
             aa_change = COALESCE(variant_transcripts.aa_change, EXCLUDED.aa_change),
             hpo_sim_score = COALESCE(variant_transcripts.hpo_sim_score, EXCLUDED.hpo_sim_score),
             moi = COALESCE(variant_transcripts.moi, EXCLUDED.moi)`,
        [
          variantId,
          row.transcript_id,
          row.gene_symbol,
          row.consequence,
          row.func,
          row.cdna,
          row.aa_change,
          row.hpo_sim_score,
          row.moi
        ]
      )
      await client.query(
        `UPDATE ${this.schemaName}.variant_transcripts SET is_selected = 0 WHERE variant_id = $1`,
        [variantId]
      )
      const selectedRow = await this.selectTranscript(client, variantId, transcript.transcript_id)
      const caseId = await this.updateVariantFromSelectedTranscript(
        client,
        variantId,
        selectedRow,
        summaryLocked
      )
      return { success: true, caseId }
    })
  }

  /** Locks the variant, whose transcript is the selected one, until it is switched. */
  private async compareSelected(
    client: Pick<PoolClient, 'query'>,
    variantId: number,
    next: string,
    expected: ExpectedValues | undefined
  ): Promise<void> {
    if (expected === undefined) return
    const { rows } = await client.query<{ transcript: string | null }>(
      `SELECT transcript FROM ${this.schemaName}.variants WHERE id = $1 FOR UPDATE`,
      [variantId]
    )
    const transcript = rows[0]?.transcript ?? null
    assertExpectedValues(expected, { transcript }, { transcript: next })
  }

  /** Imports may store a variant's transcript on the variant alone. */
  private async keepCurrentTranscript(
    client: Pick<PoolClient, 'query'>,
    variantId: number
  ): Promise<void> {
    await client.query(
      `INSERT INTO ${this.schemaName}.variant_transcripts
         (variant_id, transcript_id, gene_symbol, consequence, func, cdna, aa_change,
          hpo_sim_score, moi, is_selected)
       SELECT id, transcript, gene_symbol, consequence, func, cdna, aa_change,
              hpo_sim_score, moi, 0
         FROM ${this.schemaName}.variants
        WHERE id = $1 AND transcript IS NOT NULL AND transcript <> ''
       ON CONFLICT (variant_id, ${this.transcriptKey}) DO NOTHING`,
      [variantId]
    )
  }

  private async geneLevelAnnotations(
    client: Pick<PoolClient, 'query'>,
    variantId: number
  ): Promise<GeneLevelAnnotation[]> {
    const result = await client.query(
      `SELECT gene_symbol, hpo_sim_score, moi FROM ${this.schemaName}.variants WHERE id = $1
       UNION ALL
       SELECT gene_symbol, hpo_sim_score, moi
         FROM ${this.schemaName}.variant_transcripts WHERE variant_id = $1`,
      [variantId]
    )
    return result.rows as GeneLevelAnnotation[]
  }

  private async selectTranscript(
    client: Pick<PoolClient, 'query'>,
    variantId: number,
    transcriptId: string
  ): Promise<Record<string, unknown>> {
    const selected = await client.query(
      `UPDATE ${this.schemaName}.variant_transcripts
          SET is_selected = 1
        WHERE variant_id = $1 AND transcript_id = $2
        RETURNING ${transcriptColumns}`,
      [variantId, transcriptId]
    )
    const selectedRow = selected.rows[0]
    if (selectedRow === undefined) {
      throw new Error(`Transcript ${transcriptId} not found for variant ${variantId}`)
    }
    return selectedRow
  }

  /** Returns the variant's case. */
  private async updateVariantFromSelectedTranscript(
    client: Pick<PoolClient, 'query'>,
    variantId: number,
    transcript: Record<string, unknown>,
    summaryLocked: boolean
  ): Promise<number | undefined> {
    // The cohort summary keeps one representative annotation per coordinate
    // (its most severe carrier row) and the per-gene aggregates count this
    // row under its gene. Both change with the selected transcript. With the
    // summary write lock they are maintained here, in the transaction of the
    // variant update. Without it (somebody holds it for longer than a user
    // should wait) the variant is updated all the same and a rebuild is
    // requested: the cohort view reports the summary as stale until then.
    const geneScope = { schema: this.schema, client, variantId }
    const geneChanges =
      summaryLocked &&
      (await beginVariantGeneChange(
        { ...geneScope, nextGeneSymbol: (transcript.gene_symbol as string | null) ?? null },
        lockSummaryForWrite
      ))

    const caseId = await this.writeSelectedTranscriptToVariant(client, variantId, transcript)

    if (!summaryLocked) {
      await requestSummaryRebuildForVariant({
        ...geneScope,
        reason: `transcript_switch_variant_${variantId}`
      })
      return caseId
    }
    if (geneChanges) await addVariantToGeneSummary(geneScope)
    await recomputeSummaryForVariant(geneScope)
    return caseId
  }

  private async writeSelectedTranscriptToVariant(
    client: Pick<PoolClient, 'query'>,
    variantId: number,
    transcript: Record<string, unknown>
  ): Promise<number | undefined> {
    const semantics = canonicalizeTranscriptSemantics(
      (transcript.consequence as string | null | undefined) ?? null,
      (transcript.func as string | null | undefined) ?? null
    )
    const updated = await client.query(
      `UPDATE ${this.schemaName}.variants
          SET transcript = $2,
              gene_symbol = $3,
              consequence = $4,
              func = $5,
              cdna = $6,
              aa_change = $7,
              hpo_sim_score = $8,
              moi = $9,
              impact_rank = $10
        WHERE id = $1
        RETURNING case_id`,
      [
        variantId,
        transcript.transcript_id,
        transcript.gene_symbol,
        semantics.consequence,
        semantics.func,
        transcript.cdna,
        transcript.aa_change,
        transcript.hpo_sim_score,
        transcript.moi,
        // The stored rank must describe the stored impact (#469).
        impactRank(semantics.consequence)
      ]
    )
    await offerColumnValues(client, this.schemaName, variantId, {
      transcript: transcript.transcript_id,
      gene_symbol: transcript.gene_symbol,
      consequence: semantics.consequence,
      func: semantics.func,
      cdna: transcript.cdna,
      aa_change: transcript.aa_change,
      moi: transcript.moi
    })
    const caseId = updated.rows?.[0]?.case_id
    return caseId === undefined ? undefined : toNumber(caseId)
  }

  private toTranscriptAnnotation(row: Record<string, unknown>): TranscriptAnnotation {
    return {
      id: toNumber(row.id),
      variant_id: toNumber(row.variant_id),
      transcript_id: row.transcript_id as string,
      gene_symbol: (row.gene_symbol as string | null) ?? null,
      consequence: (row.consequence as string | null) ?? null,
      func: (row.func as string | null) ?? null,
      cdna: (row.cdna as string | null) ?? null,
      aa_change: (row.aa_change as string | null) ?? null,
      hpo_sim_score: (row.hpo_sim_score as number | null) ?? null,
      moi: (row.moi as string | null) ?? null,
      is_selected: toBoolean(row.is_selected),
      is_mane_select: toNullableBoolean(row.is_mane_select),
      is_canonical: toNullableBoolean(row.is_canonical)
    }
  }
}
