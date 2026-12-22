/**
 * The per-case column metadata cache of a read connection (a pool worker)
 * survives commits that change no variant, and never a change of the case.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { createRepositories } from '../../../src/main/database/createRepositories'

describe('case column metadata of a read connection', () => {
  let dir: string
  let writer: DatabaseService
  let readDb: Database.Database
  let reader: ReturnType<typeof createRepositories>
  let caseId: number

  const variant = (pos: number, gene_symbol: string): never =>
    ({
      chr: '1',
      pos,
      ref: 'A',
      alt: 'G',
      gene_symbol,
      consequence: 'HIGH',
      gnomad_af: null,
      cadd: null,
      clinvar: null,
      gt_num: '0/1'
    }) as never
  const genes = (): string[] | undefined =>
    reader.variants.getAllColumnMetas(caseId).find((m) => m.key === 'gene_symbol')?.distinctValues

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-case-meta-'))
    writer = new DatabaseService(join(dir, 'meta.db'))
    caseId = writer.cases.createCase('case', '/x.vcf', 1)
    writer.variants.insertVariantsBatch(caseId, [variant(100, 'BRCA1')])
    writer.cohortSummary.rebuild()
    readDb = new Database(join(dir, 'meta.db'))
    readDb.pragma('query_only = ON')
    reader = createRepositories(readDb)
  })
  afterEach(() => {
    readDb.close()
    writer.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('survives commits that change no variant of the case', () => {
    const cached = reader.variants.getAllColumnMetas(caseId)
    const variantId = writer.database.prepare('SELECT id FROM variants').pluck().get() as number
    writer.auditLog.appendEntry({
      action_type: 'acmg_change',
      entity_type: 'case_variant',
      entity_key: 'x',
      old_value: null,
      new_value: null,
      user_name: null
    } as never)
    writer.annotations.upsertPerCaseAnnotation(caseId, variantId, { starred: 1 })
    const other = writer.cases.createCase('other', '/y.vcf', 1)
    writer.variants.insertVariantsBatch(other, [variant(300, 'OTHER')])
    expect(reader.variants.getAllColumnMetas(caseId)).toBe(cached)
  })

  it('sees rows another connection appended to the case', () => {
    expect(genes()).toEqual(['BRCA1'])
    writer.variants.insertVariantsBatch(caseId, [variant(200, 'TP53')])
    expect(genes()).toEqual(['BRCA1', 'TP53'])
  })

  it('sees a transcript switch, even while the cohort summary is stale', () => {
    expect(genes()).toEqual(['BRCA1'])
    const variantId = writer.database.prepare('SELECT id FROM variants').pluck().get() as number
    const switchTo = (gene: string, transcript_id: string): void => {
      writer.transcripts.insertTranscriptAndSwitch(variantId, {
        transcript_id,
        gene_symbol: gene,
        consequence: 'HIGH',
        func: 'stop_gained',
        cdna: null,
        aa_change: null,
        hpo_sim_score: null,
        moi: null,
        is_selected: 1
      })
    }
    switchTo('GENEB', 'T1')
    expect(genes()).toEqual(['GENEB'])
    writer.cohortSummary.markStale()
    switchTo('GENEC', 'T2')
    expect(genes()).toEqual(['GENEC'])
  })

  it('sees a chromosome renamed by a confirmed genome build', () => {
    const chromosomes = (): string[] | undefined =>
      reader.variants.getAllColumnMetas(caseId).find((m) => m.key === 'chr')?.distinctValues
    writer.database
      .prepare(
        `INSERT INTO contig_build_review (case_id, stored_build, suggested_build, reason, created_at)
         VALUES (?, 'GRCh37', 'GRCh38', 'mismatch', 0)`
      )
      .run(caseId)
    expect(chromosomes()).toEqual(['1'])
    writer.cases.resolveBuildReviews([{ caseId, build: 'GRCh38' }])
    expect(chromosomes()).toEqual(['chr1'])
  })
})
