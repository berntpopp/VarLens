// @vitest-environment node
/**
 * The SQLite import pipeline stores `impact_rank` / `clinvar_rank` next to the
 * raw `consequence` (impact) and `clinvar` strings (#469), for VCF annotated by
 * VEP (CSQ) and SnpEff (ANN) and for JSON, on the worker path and on the
 * main-thread path. The ranks are what the cohort summary picks its
 * representative row by, so a row imported without them would never win.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as DatabaseType } from 'better-sqlite3-multiple-ciphers'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { initializeSchema } from '../../../src/main/database/schema'
import { runMigrations } from '../../../src/main/database/migrations'
import { runImportSession } from '../../../src/main/workers/import-worker'
import { clinvarRank, impactRank } from '../../../src/shared/config/severity.config'
import { IMPORT_MESSAGES } from '../../../src/shared/config/import.config'
import type { MainMessage, WorkerMessage } from '../../../src/shared/types/import-worker'

type StartMessage = Extract<MainMessage, { type: 'start' }>
type FileRequest = StartMessage['files'][number]

const VCF_DIR = resolve(__dirname, '../../test-data/vcf')
const VEP_VCF = join(VCF_DIR, 'single-sample.vep.vcf.gz')
const SNPEFF_VCF = join(VCF_DIR, 'single-sample.snpeff.vcf.gz')
/** CSQ and ANN records with ClinVar significance in CSQ and in INFO. */
const SYNTHETIC_VCF = join(VCF_DIR, 'synthetic-unit-test.vcf')

const JSON_VARIANTS = [
  { consequence: 'HIGH', clinvar: 'Pathogenic' },
  { consequence: 'MODERATE', clinvar: 'Pathogenic/Likely_pathogenic' },
  { consequence: 'LOW', clinvar: 'Conflicting_interpretations_of_pathogenicity' },
  { consequence: 'MODIFIER', clinvar: 'uncertain_significance&likely_benign' },
  { consequence: 'MODERATE', clinvar: 'Benign' },
  { consequence: null, clinvar: null }
].map((annotation, index) => ({
  chr: 'chr1',
  pos: 100 + index,
  ref: 'A',
  alt: 'G',
  gene_symbol: 'GENE',
  gt_num: '0/1',
  func: 'missense_variant',
  ...annotation
}))

interface RankedRow {
  consequence: string | null
  clinvar: string | null
  impact_rank: number
  clinvar_rank: number
}

const rowsOf = (db: DatabaseType, caseName: string): RankedRow[] =>
  db
    .prepare(
      `SELECT v.consequence, v.clinvar, v.impact_rank, v.clinvar_rank
         FROM variants v JOIN cases c ON c.id = v.case_id
        WHERE c.name = ? ORDER BY v.id`
    )
    .all(caseName) as RankedRow[]

/** Every stored rank is the configured rank of the stored string. */
function expectRanksMatchStrings(rows: RankedRow[]): void {
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    expect(row, JSON.stringify(row)).toMatchObject({
      impact_rank: impactRank(row.consequence),
      clinvar_rank: clinvarRank(row.clinvar)
    })
  }
}

const distinct = (rows: RankedRow[], key: 'impact_rank' | 'clinvar_rank'): number[] =>
  [...new Set(rows.map((row) => row[key]))].sort((a, b) => a - b)

describe('SQLite import stores severity ranks (#469)', () => {
  let dir: string
  let dbPath: string
  let db: DatabaseType

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-severity-ranks-'))
    dbPath = join(dir, 'test.db')
    db = new Database(dbPath)
    initializeSchema(db)
    runMigrations(db)
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  let lastMessages: WorkerMessage[] = []

  async function importFiles(files: Array<Partial<FileRequest>>): Promise<void> {
    const messages: WorkerMessage[] = []
    await runImportSession(
      {
        type: 'start',
        files: files.map((f) => ({ fallbackGenomeBuild: 'GRCh38', ...f })),
        dbPath
      } as StartMessage,
      { postMessage: (message) => messages.push(message) },
      () => false
    )
    lastMessages = messages
    const done = messages.find((message) => message.type === 'complete')
    if (done?.type !== 'complete') throw new Error('session did not complete')
    expect(done.results.details.map((detail) => detail.status)).toEqual(files.map(() => 'success'))
  }

  const vcf = (filePath: string, caseName: string): Partial<FileRequest> => ({
    filePath,
    caseName,
    vcfSelectedSamples: ['HG005'],
    vcfGenomeBuild: 'GRCh38'
  })

  it('worker path: VEP CSQ, SnpEff ANN and INFO ClinVar', async () => {
    await importFiles([
      vcf(VEP_VCF, 'vep'),
      vcf(SNPEFF_VCF, 'snpeff'),
      vcf(SYNTHETIC_VCF, 'synthetic')
    ])

    for (const caseName of ['vep', 'snpeff', 'synthetic']) {
      const rows = rowsOf(db, caseName)
      expectRanksMatchStrings(rows)
      // Real annotation: more than one impact level was ranked.
      expect(distinct(rows, 'impact_rank').filter((rank) => rank > 0).length).toBeGreaterThan(1)
    }
    // #547: VEP's %3D escape is decoded on import (single-sample.vep has 14 of them).
    const hgvsp = db
      .prepare(
        `SELECT v.aa_change FROM variants v JOIN cases c ON c.id = v.case_id
          WHERE c.name = 'vep' AND v.aa_change IS NOT NULL`
      )
      .all() as Array<{ aa_change: string }>
    expect(hgvsp.some((row) => row.aa_change.endsWith('='))).toBe(true)
    expect(hgvsp.filter((row) => row.aa_change.includes('%'))).toEqual([])
    // ClinVar from the CSQ field and from the standalone INFO field.
    expect(distinct(rowsOf(db, 'synthetic'), 'clinvar_rank')).toContain(
      clinvarRank('Likely_pathogenic')
    )
  })

  it('worker path: JSON', async () => {
    const file = join(dir, 'ranks.json')
    writeFileSync(file, JSON.stringify({ variants: JSON_VARIANTS }))
    await importFiles([{ filePath: file, caseName: 'json' }])

    expect(rowsOf(db, 'json')).toEqual([
      { consequence: 'HIGH', clinvar: 'Pathogenic', impact_rank: 4, clinvar_rank: 15 },
      {
        consequence: 'MODERATE',
        clinvar: 'Pathogenic/Likely_pathogenic',
        impact_rank: 3,
        clinvar_rank: 14
      },
      {
        consequence: 'LOW',
        clinvar: 'Conflicting_interpretations_of_pathogenicity',
        impact_rank: 2,
        clinvar_rank: 12
      },
      {
        consequence: 'MODIFIER',
        clinvar: 'uncertain_significance&likely_benign',
        impact_rank: 1,
        clinvar_rank: 11
      },
      { consequence: 'MODERATE', clinvar: 'Benign', impact_rank: 3, clinvar_rank: 2 },
      { consequence: null, clinvar: null, impact_rank: 0, clinvar_rank: 0 }
    ])
  })

  it('reports the ClinVar strings it could not rank, once per file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const file = join(dir, 'odd.json')
      const odd = ['Pathogenic', 'P', 'reviewed: fine', 'reviewed: fine', 'see notes']
      writeFileSync(
        file,
        JSON.stringify({
          variants: odd.map((clinvar, index) => ({
            ...JSON_VARIANTS[0],
            pos: 500 + index,
            clinvar
          }))
        })
      )
      const ranked = join(dir, 'ranked.json')
      writeFileSync(ranked, JSON.stringify({ variants: JSON_VARIANTS }))
      await importFiles([
        { filePath: file, caseName: 'odd' },
        { filePath: ranked, caseName: 'ranked' }
      ])

      const reports = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((m) => /ClinVar/.test(m))
      expect(reports).toEqual([
        // Without the case name, which often is the patient's.
        '[import-worker] 2 ClinVar significance value(s) are not in the severity ' +
          'configuration and rank as unknown: "reviewed: fine", "see notes"'
      ])
      // The same strings travel with the result, per file, so the import
      // summary can show them: the log alone never reaches the user.
      const done = lastMessages.find((message) => message.type === 'complete')
      expect(done?.type === 'complete' && done.results.details).toMatchObject([
        { caseName: 'odd', unrankedClinvar: ['reviewed: fine', 'see notes'] },
        { caseName: 'ranked' }
      ])
      expect(done?.type === 'complete' && done.results.details[1].unrankedClinvar).toBeUndefined()
      const fileDone = lastMessages.find((message) => message.type === 'file-complete')
      expect(fileDone?.type === 'file-complete' && fileDone.result.unrankedClinvar).toEqual([
        'reviewed: fine',
        'see notes'
      ])
      // Unknown is rank 0: stored, displayed, never guessed.
      expect(rowsOf(db, 'odd').map((row) => row.clinvar_rank)).toEqual([15, 15, 0, 0, 0])
    } finally {
      warn.mockRestore()
    }
  })

  it('reports --minimal sites whose CSQ matches no single ALT (#556)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const file = join(dir, 'minimal.vcf')
      const csq = (allele: string) => `CSQ=${allele}|intron_variant|MODIFIER|GENE1|T1`
      writeFileSync(
        file,
        [
          '##fileformat=VCFv4.2',
          '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. Format: Allele|Consequence|IMPACT|SYMBOL|Feature">',
          "##VEP-command-line='vep --cache --minimal --vcf'",
          '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
          '##contig=<ID=chr1,length=248956422>',
          '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tHG005',
          `chr1\t100\t.\tCAT\tC,CA\t50\tPASS\t${csq('-')}\tGT\t1/2`,
          `chr1\t200\t.\tA\tG\t50\tPASS\t${csq('G')}\tGT\t0/1`
        ].join('\n') + '\n'
      )
      await importFiles([vcf(file, 'minimal')])

      const done = lastMessages.find((message) => message.type === 'complete')
      expect(done?.type === 'complete' && done.results.details[0].csqAmbiguousSites).toBe(1)
      expect(
        warn.mock.calls.map((call) => String(call[0])).filter((m) => /allele_number/.test(m))
      ).toEqual([`[import-worker] ${IMPORT_MESSAGES.csqAmbiguousSites(1)}`])
    } finally {
      warn.mockRestore()
    }
  })

  it('counts gnomAD AF values outside [0, 1] per file and keeps them as imported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const file = join(dir, 'af.json')
      const afs = [0, 0.0193, 1, 40, -0.1, null]
      writeFileSync(
        file,
        JSON.stringify({
          variants: afs.map((gnomad_af, index) => ({
            ...JSON_VARIANTS[0],
            pos: 700 + index,
            gnomad_af
          }))
        })
      )
      const clean = join(dir, 'clean.json')
      writeFileSync(clean, JSON.stringify({ variants: JSON_VARIANTS }))
      await importFiles([
        { filePath: file, caseName: 'af' },
        { filePath: clean, caseName: 'clean' }
      ])

      const done = lastMessages.find((message) => message.type === 'complete')
      expect(done?.type === 'complete' && done.results.details).toMatchObject([
        { caseName: 'af', afOutOfRange: 2 },
        { caseName: 'clean' }
      ])
      expect(done?.type === 'complete' && done.results.details[1].afOutOfRange).toBeUndefined()
      expect(
        warn.mock.calls.map((call) => String(call[0])).filter((m) => /gnomAD AF/.test(m))
      ).toEqual([`[import-worker] ${IMPORT_MESSAGES.afOutOfRange(2)}`])
      const stored = db
        .prepare(
          `SELECT v.gnomad_af FROM variants v JOIN cases c ON c.id = v.case_id
            WHERE c.name = 'af' ORDER BY v.id`
        )
        .all()
        .map((row) => (row as { gnomad_af: number | null }).gnomad_af)
      expect(stored).toEqual(afs)
    } finally {
      warn.mockRestore()
    }
  })
})
