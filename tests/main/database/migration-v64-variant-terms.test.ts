/**
 * Migration v64: the search index of consequence terms and transcripts. It is
 * filled from the stored rows, and every later change of a row reaches it.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Database } from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DatabaseService } from '../../../src/main/database'
import {
  migrateVariantTermsFts,
  VARIANT_TERMS_FTS_TABLE
} from '../../../src/main/database/fts-trigger-management'
import { LATEST_SQLITE_SCHEMA_VERSION } from '../../../src/main/database/migrations'

const T = VARIANT_TERMS_FTS_TABLE
const ROWS = [
  { pos: 1, gene_symbol: 'BRCA1', func: 'missense_variant', transcript: 'NM_007294.4' },
  { pos: 2, gene_symbol: 'TP53', func: 'stop_gained&splice_region_variant', transcript: null },
  { pos: 3, gene_symbol: null, func: null, transcript: null }
]

describe.each([
  ['plain', undefined],
  ['encrypted', 'correct horse']
])('migration v64: search index of consequence terms (%s database)', (_name, key) => {
  let dir: string
  let service: DatabaseService
  let caseId: number
  const file = (): string => join(dir, 'v61.db')
  const db = (): Database => service.database

  const schema = (): unknown[] =>
    db().prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all()
  const found = (search_query: string): number[] =>
    service.variants
      .getVariants({ case_id: caseId, search_query }, 100, 0)
      .data.map(({ pos }) => pos)
      .sort()
  const expectIndexExact = (): void => {
    expect(() =>
      db().exec(`INSERT INTO ${T}(${T}, rank) VALUES('integrity-check', 1)`)
    ).not.toThrow()
  }
  /** What a v61 database holds: no index, no triggers. */
  const closeAsV61 = (): void => {
    db().exec(`DROP TABLE ${T}; DROP TRIGGER ${T}_ai; DROP TRIGGER ${T}_au; DROP TRIGGER ${T}_ad`)
    db().pragma('user_version = 61')
    service.close()
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-v64-'))
    service = new DatabaseService(file(), key)
    caseId = service.cases.createCase('v61', '/v61.vcf', 1)
    service.variants.insertVariantsBatch(
      caseId,
      ROWS.map((row) => ({
        chr: '1',
        ref: 'A',
        alt: 'G',
        consequence: 'HIGH',
        gnomad_af: null,
        cadd: null,
        clinvar: null,
        ...row
      })) as never
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('indexes the stored rows and ends with the schema of a new database', () => {
    const fresh = schema()
    closeAsV61()

    service = new DatabaseService(file(), key)

    expect(db().pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
    expect(schema()).toEqual(fresh)
    expectIndexExact()
    expect(found('missense')).toEqual([1])
    expect(found('"splice region"')).toEqual([2])
    expect(found('NM_007294.4')).toEqual([1])
    expect(found('NOT "missense variant"')).toEqual([2, 3])
  })

  it('leaves nothing behind when it stops half-way, and completes at the next start', () => {
    closeAsV61()
    service = new DatabaseService(file(), key)
    const complete = schema()
    db().exec(`DROP TABLE ${T}; DROP TRIGGER ${T}_ai; DROP TRIGGER ${T}_au; DROP TRIGGER ${T}_ad`)
    db().pragma('user_version = 61')
    const before = schema()

    // The table is there and filled; the triggers are not.
    const exec = db().exec.bind(db())
    vi.spyOn(db(), 'exec').mockImplementation((sql: string) => {
      if (sql.includes(`${T}_ai`)) throw new Error('disk I/O error')
      return exec(sql)
    })
    expect(() => migrateVariantTermsFts(db())).toThrow('disk I/O error')
    vi.restoreAllMocks()
    expect(schema()).toEqual(before)
    expect(db().prepare('SELECT COUNT(*) FROM variants').pluck().get()).toBe(ROWS.length)

    service.close()
    service = new DatabaseService(file(), key)
    expect(schema()).toEqual(complete)
    expect(found('missense')).toEqual([1])
  })

  it('runs again over its own result', () => {
    const before = schema()
    db().pragma('user_version = 61')
    service.close()
    service = new DatabaseService(file(), key)
    expect(schema()).toEqual(before)
    expectIndexExact()
    expect(found('missense')).toEqual([1])
  })

  it('follows a chosen transcript, an edit of another column and a deleted case', () => {
    const { id } = service.variants.getVariants({ case_id: caseId, search_query: 'BRCA1' }, 1)
      .data[0]
    service.transcripts.insertTranscriptAndSwitch(id, {
      transcript_id: 'ENST00000357654.9',
      gene_symbol: 'BRCA1',
      consequence: 'LOW',
      func: 'synonymous_variant',
      cdna: null,
      aa_change: null,
      hpo_sim_score: null,
      moi: null,
      is_selected: 1
    })
    expect(found('synonymous')).toEqual([1])
    expect(found('ENST00000357654')).toEqual([1])
    expect(found('missense')).toEqual([])
    expect(found('NM_007294.4')).toEqual([])

    db().prepare("UPDATE variants SET clinvar = 'Pathogenic'").run()
    expectIndexExact()

    service.cases.deleteCase(caseId)
    expectIndexExact()
    expect(
      db().prepare(`SELECT COUNT(*) FROM ${T} WHERE ${T} MATCH 'synonymous'`).pluck().get()
    ).toBe(0)
  })
})
