/** An audited annotation edit and its history entry are stored together or not at all. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { InvalidParametersError } from '../../../src/main/ipc/errors'
import { executeSqliteWriteTask } from '../../../src/main/storage/sqlite/sqlite-write-dispatch'
import { makeVariant } from '../../utils/make-variant'
import { OVERRIDE_REASON_REQUIRED } from '../../../src/shared/acmg/acmg-evidence'

const COORDS = { chr: 'chr1', pos: 1, ref: 'A', alt: 'G', genome_build: 'GRCh38' }

describe('audited annotation writes are atomic', () => {
  let db: DatabaseService
  let caseId: number
  let variantId: number

  beforeEach(() => {
    db = new DatabaseService(':memory:')
    caseId = db.cases.createCase('audit', '/x.vcf', 1)
    db.variants.insertVariantsBatch(caseId, [
      makeVariant({ ...COORDS, gene_symbol: 'G', consequence: null })
    ])
    variantId = db.database.prepare('SELECT id FROM variants').pluck().get() as number
  })
  afterEach(() => db.close())

  const count = (table: string): number =>
    db.database.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
  const edits = (updates: object): Array<[string, unknown]> => [
    ['global', { type: 'annotations:upsertGlobalWithAudit', params: [COORDS, updates] }],
    [
      'per case',
      { type: 'annotations:upsertPerCaseWithAudit', params: [caseId, variantId, updates] }
    ],
    [
      'batch',
      { type: 'annotations:batchUpsertPerCaseWithAudit', params: [caseId, [variantId], updates] }
    ]
  ]

  it('stores neither when the history entry cannot be written', async () => {
    db.database.exec(
      "CREATE TEMP TRIGGER full BEFORE INSERT ON main.audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    )
    for (const [name, task] of edits({ acmg_classification: 'Pathogenic' })) {
      await expect(executeSqliteWriteTask(db, task as never), name).rejects.toThrow()
    }
    expect([count('variant_annotations'), count('case_variant_annotations')]).toEqual([0, 0])
  })

  it('stores neither when the edit itself fails', async () => {
    db.database.exec(
      "CREATE TEMP TRIGGER g BEFORE INSERT ON main.variant_annotations BEGIN SELECT RAISE(ABORT, 'x'); END;" +
        "CREATE TEMP TRIGGER c BEFORE INSERT ON main.case_variant_annotations BEGIN SELECT RAISE(ABORT, 'x'); END"
    )
    for (const [name, task] of edits({ acmg_classification: 'Pathogenic' })) {
      await expect(executeSqliteWriteTask(db, task as never), name).rejects.toThrow()
    }
    expect(count('audit_log')).toBe(0)
  })

  it('stores both on success, with the replaced value', async () => {
    for (const acmg of ['Benign', 'Pathogenic']) {
      for (const [, task] of edits({ acmg_classification: acmg }).slice(0, 2)) {
        await executeSqliteWriteTask(db, task as never)
      }
    }
    expect(
      db.database.prepare('SELECT old_value, new_value FROM audit_log ORDER BY id').all()
    ).toStrictEqual([
      { old_value: null, new_value: '{"acmg_classification":"Benign"}' },
      { old_value: null, new_value: '{"acmg_classification":"Benign"}' },
      {
        old_value: '{"acmg_classification":"Benign"}',
        new_value: '{"acmg_classification":"Pathogenic"}'
      },
      {
        old_value: '{"acmg_classification":"Benign"}',
        new_value: '{"acmg_classification":"Pathogenic"}'
      }
    ])
  })

  it('keeps the validation error of a refused override readable', async () => {
    const evidence = JSON.stringify({ is_override: true })
    for (const [name, task] of edits({
      acmg_classification: 'Pathogenic',
      acmg_evidence: evidence
    })) {
      const error = await executeSqliteWriteTask(db, task as never).catch((e: unknown) => e)
      expect(error, name).toBeInstanceOf(InvalidParametersError)
      expect((error as Error).message).toBe(OVERRIDE_REASON_REQUIRED)
    }
  })
})
