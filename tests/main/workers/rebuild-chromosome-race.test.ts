/**
 * The cancellable summary rebuild waits for the write lock. Chromosomes an
 * import publishes during that wait must be in the summary it marks current.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { rebuildCohortSummaryCancellable } from '../../../src/main/workers/cancellable-summary-rebuild'

let dir: string
let importer: DatabaseService
let rebuilder: Database.Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'varlens-race-'))
  importer = new DatabaseService(join(dir, 'race.db'))
  rebuilder = new Database(join(dir, 'race.db'))
})
afterEach(() => {
  rebuilder.close()
  importer.close()
  rmSync(dir, { recursive: true, force: true })
})

const importCase = (name: string, chr: string): void => {
  importer.variants.insertVariantsBatch(importer.cases.createCase(name, '/x.vcf', 1), [
    {
      chr,
      pos: 5,
      ref: 'A',
      alt: 'G',
      gene_symbol: 'G',
      consequence: null,
      gt_num: '0/1',
      gnomad_af: null,
      cadd: null,
      clinvar: null
    }
  ] as never)
}

it('includes a chromosome published while the rebuild waits for the lock', async () => {
  importCase('first', 'chr1')
  const exec = rebuilder.exec.bind(rebuilder)
  rebuilder.exec = (sql: string) => {
    // What the lock wait allows: the import commits just before BEGIN returns.
    if (sql === 'BEGIN IMMEDIATE') importCase('second', 'chrY')
    return exec(sql)
  }

  expect(await rebuildCohortSummaryCancellable(rebuilder, () => false)).toBe('rebuilt')
  expect(
    importer.database.prepare('SELECT chr FROM cohort_variant_summary ORDER BY chr').pluck().all()
  ).toEqual(['chr1', 'chrY'])
  expect(importer.cohortSummary.getStatus().is_stale).toBe(false)
})
