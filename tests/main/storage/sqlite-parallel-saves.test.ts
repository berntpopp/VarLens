/**
 * Two programs have the same database file open. The second one saves exactly
 * between the comparison and the write of the first one.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import { StoredValueChangedError } from '../../../src/main/database/errors'
import { executeSqliteWriteTask } from '../../../src/main/storage/sqlite/sqlite-write-dispatch'
import type { StorageWriteTask } from '../../../src/main/storage/write-executor'
import { makeVariant } from '../../utils/make-variant'

describe('two programs with one SQLite file', () => {
  let dir: string
  let ours: DatabaseService
  let theirs: DatabaseService
  let caseId: number
  let variantId: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-two-programs-'))
    ours = new DatabaseService(join(dir, 'shared.db'))
    theirs = new DatabaseService(join(dir, 'shared.db'))
    // Both run in this thread, so a wait could never end.
    theirs.database.pragma('busy_timeout = 0')
    caseId = ours.cases.createCase('shared', '/x.vcf', 1)
    ours.variants.insertVariantsBatch(caseId, [
      makeVariant({ chr: 'chr1', pos: 1, ref: 'A', alt: 'G', gene_symbol: 'G', consequence: null })
    ])
    variantId = ours.database.prepare('SELECT id FROM variants').pluck().get() as number
  })
  afterEach(() => {
    ours.close()
    theirs.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const notes = (text: string): StorageWriteTask => ({
    type: 'case-metadata:upsert',
    params: [caseId, { notes: text }],
    expected: { notes: [null] }
  })
  const comment = (text: string): StorageWriteTask => ({
    type: 'annotations:upsertPerCaseWithAudit',
    params: [caseId, variantId, { per_case_comment: text }],
    expected: { per_case_comment: [null] }
  })
  const bulk = (text: string): StorageWriteTask => ({
    type: 'annotations:batchUpsertPerCaseWithAudit',
    params: [caseId, [variantId], { per_case_comment: text }],
    expectedByVariant: { [variantId]: { per_case_comment: [null] } }
  })

  it.each([
    ['a record', notes, 'notes', () => ours.metadata.getCaseMetadata(caseId)?.notes],
    ...[comment, bulk].map(
      (task) =>
        [
          task === bulk ? 'a bulk change' : 'an annotation',
          task,
          'per_case_comment',
          () => ours.annotations.getPerCaseAnnotation(caseId, variantId)?.per_case_comment
        ] as const
    )
  ] as const)('nothing comes between comparing and writing %s', async (_, save, field, stored) => {
    const [repository, method] =
      field === 'notes'
        ? ([ours.storedRecords, 'find'] as const)
        : ([ours.annotations, 'getPerCaseAnnotation'] as const)
    const read = (repository as never as Record<string, (...args: unknown[]) => unknown>)[method]
    let between: Promise<unknown> | undefined
    const hook = vi.spyOn(repository as never, method as never) as ReturnType<typeof vi.fn>
    hook.mockImplementation((...args: unknown[]) => {
      const found = read.apply(repository, args)
      between ??= executeSqliteWriteTask(theirs, save('Ben')).catch((error: unknown) => error)
      return found
    })

    await executeSqliteWriteTask(ours, save('Ann'))
    hook.mockRestore()

    expect(((await between) as Error).cause).toMatchObject({ code: 'SQLITE_BUSY' })
    expect(stored()).toBe('Ann')
    // Once it may write, it learns that somebody else was first.
    const refused = await executeSqliteWriteTask(theirs, save('Ben')).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(StoredValueChangedError)
    expect(stored()).toBe('Ann')
  })

  it('a refused save leaves no history entry', async () => {
    const entries = (): unknown =>
      ours.database.prepare('SELECT COUNT(*) FROM audit_log').pluck().get()
    const classify = (acmg_classification: 'Benign' | 'Pathogenic'): StorageWriteTask => ({
      type: 'annotations:upsertPerCaseWithAudit',
      params: [caseId, variantId, { acmg_classification }],
      expected: { acmg_classification: [null] }
    })
    await executeSqliteWriteTask(ours, classify('Benign'))
    expect(entries()).toBe(1)
    await expect(executeSqliteWriteTask(theirs, classify('Pathogenic'))).rejects.toThrow()
    expect(entries()).toBe(1)
  })
})
