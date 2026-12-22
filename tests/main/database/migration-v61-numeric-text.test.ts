/**
 * Migration v61: '' and '.' that columnar JSON imports stored as text in
 * number columns become NULL, so range filters treat them as missing.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { LATEST_SQLITE_SCHEMA_VERSION } from '../../../src/main/database/migrations'
import { migrateNumericText } from '../../../src/main/database/numeric-text-migration'
import { VARIANT_EDIT_STAMP_KEY } from '../../../src/shared/sql/cohort-summary-rebuild'

interface Cells {
  af: unknown
  cadd: unknown
  qual?: unknown
  hpo?: unknown
}

/** pos → the values as the old import bound them. */
const CELLS: Record<number, Cells> = {
  100: { af: '', cadd: '.', qual: '', hpo: '.' },
  200: { af: '.', cadd: 12 },
  300: { af: 0.5, cadd: 30 },
  // Text that is a number: the column affinity converts it when it is stored.
  400: { af: '0.001', cadd: ' 2.5e1 ', qual: '99', hpo: '0.7' }
}

describe.each([
  ['plain', undefined],
  ['encrypted', 'correct horse']
])('migration v61: missing numbers stored as text (%s database)', (_name, key) => {
  let dir: string
  let db: DatabaseService
  let cases: number[]
  const open = (): DatabaseService => new DatabaseService(join(dir, 'v60.db'), key)

  const insert = (caseId: number, pos: number, cells: Cells): void => {
    const { af, cadd, qual = null, hpo = null } = cells
    const { lastInsertRowid } = db.database
      .prepare(
        `INSERT INTO variants (case_id, chr, pos, ref, alt, gene_symbol, consequence, clinvar,
           gt_num, gnomad_af, cadd, qual, hpo_sim_score)
         VALUES (?, '1', ?, 'A', 'G', ?, 'HIGH', '.', '0/1', ?, ?, ?, ?)`
      )
      .run(caseId, pos, `GENE${pos}`, af, cadd, qual, hpo)
    db.database
      .prepare(
        'INSERT INTO variant_transcripts (variant_id, transcript_id, cdna, hpo_sim_score) VALUES (?, ?, ?, ?)'
      )
      .run(lastInsertRowid, 'NM_1', '.', hpo)
  }
  /** Reopen as a v60 database: the migration runs. */
  const migrate = (): void => {
    db.database.pragma('user_version = 60')
    db.close()
    db = open()
  }
  const positions = (filter: object): number[] =>
    db.variants
      .getVariants({ case_id: cases[0], ...filter }, 50, 0)
      .data.map((v) => v.pos)
      .sort((a, b) => a - b)
  const all = (sql: string): unknown[] => db.database.prepare(sql).all()
  const meta = (metaKey: string): unknown =>
    db.database.prepare('SELECT value FROM cohort_summary_meta WHERE key = ?').pluck().get(metaKey)
  const summary = (): unknown[] =>
    all('SELECT pos, gnomad_af, cadd FROM cohort_variant_summary ORDER BY pos')

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-v61-'))
    db = open()
    cases = ['a', 'b'].map((name) => db.cases.createCase(name, `/${name}.json`, 1))
    for (const [pos, cells] of Object.entries(CELLS)) insert(cases[0], Number(pos), cells)
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('returns the variants a range filter hid, and keeps every number', () => {
    // Before: the affinity already made numbers of the text at 400.
    expect(
      all('SELECT typeof(gnomad_af) af, typeof(cadd) cadd FROM variants ORDER BY pos')
    ).toEqual([
      { af: 'text', cadd: 'text' },
      { af: 'text', cadd: 'real' },
      { af: 'real', cadd: 'real' },
      { af: 'real', cadd: 'real' }
    ])
    migrate()

    expect(positions({ gnomad_af_max: 0.01 })).toEqual([100, 200, 400])
    expect(positions({ cadd_min: 20 })).toEqual([100, 300, 400]) // a missing CADD passes
    expect(
      all('SELECT pos, gnomad_af, cadd, qual, hpo_sim_score FROM variants ORDER BY pos')
    ).toEqual([
      { pos: 100, gnomad_af: null, cadd: null, qual: null, hpo_sim_score: null },
      { pos: 200, gnomad_af: null, cadd: 12, qual: null, hpo_sim_score: null },
      { pos: 300, gnomad_af: 0.5, cadd: 30, qual: null, hpo_sim_score: null },
      { pos: 400, gnomad_af: 0.001, cadd: 25, qual: 99, hpo_sim_score: 0.7 }
    ])
    // Text columns keep a '.', transcripts lose only the score.
    expect(all('SELECT DISTINCT clinvar FROM variants')).toEqual([{ clinvar: '.' }])
    expect(all('SELECT cdna, hpo_sim_score AS hpo FROM variant_transcripts ORDER BY id')).toEqual([
      { cdna: '.', hpo: null },
      { cdna: '.', hpo: null },
      { cdna: '.', hpo: null },
      { cdna: '.', hpo: 0.7 }
    ])
    expect(db.database.pragma('user_version', { simple: true })).toBe(LATEST_SQLITE_SCHEMA_VERSION)
  })

  it('has the cohort summary rebuilt without the text', () => {
    // A second carrier with real values at the position whose CADD was '.'.
    insert(cases[1], 100, { af: 0.2, cadd: 15 })
    db.cohortSummary.rebuild()
    expect(summary()[0]).toEqual({ pos: 100, gnomad_af: 0.2, cadd: '.' })
    migrate()

    expect(db.needsStartupRebuild()).toBe(true)
    db.cohortSummary.rebuild()
    expect(summary()).toEqual([
      { pos: 100, gnomad_af: 0.2, cadd: 15 },
      { pos: 200, gnomad_af: null, cadd: 12 },
      { pos: 300, gnomad_af: 0.5, cadd: 30 },
      { pos: 400, gnomad_af: 0.001, cadd: 25 }
    ])
  })

  it('moves the variant edit stamp and leaves the text search working', () => {
    db.cohortSummary.rebuild()
    const stamp = meta(VARIANT_EDIT_STAMP_KEY)
    migrate()
    expect(meta(VARIANT_EDIT_STAMP_KEY)).not.toBe(stamp)

    // The trigger suspended for the update is back, and the index matches the table.
    db.database.prepare("UPDATE variants SET gene_symbol = 'MOVED' WHERE pos = 100").run()
    expect(positions({ search_query: 'MOVED' })).toEqual([100])
    expect(positions({ search_query: 'GENE100' })).toEqual([])
    expect(() =>
      db.database.exec("INSERT INTO variants_fts(variants_fts, rank) VALUES ('integrity-check', 1)")
    ).not.toThrow()
  })

  it('writes nothing when there is nothing to repair', () => {
    migrate()
    db.cohortSummary.rebuild()
    const writes = (): unknown[] => [
      db.database.prepare('SELECT total_changes()').pluck().get(),
      db.database.pragma('schema_version', { simple: true })
    ]
    const before = writes()
    migrateNumericText(db.database)
    expect(writes()).toEqual(before)
    expect(db.needsStartupRebuild()).toBe(false)
  })
})
