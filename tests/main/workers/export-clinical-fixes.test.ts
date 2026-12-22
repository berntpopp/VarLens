import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import {
  cancelActiveExport,
  exportPostgresCohort,
  exportPostgresVariants
} from '../../../src/main/ipc/handlers/export-logic'
import {
  EXPORT_COLUMNS,
  getExportColumns,
  runExportPipeline
} from '../../../src/main/workers/export-pipeline'
import { caseExportInfoRows } from '../../../src/shared/export/filter-summary'
import { formatCellValue } from '../../../src/main/workers/export-renderer'
import { AUTO_ROUTE_ARG_SCHEMAS } from '../../../src/web/server/auto-route-schemas'
import { makeVariant } from '../../utils/make-variant'

describe('export clinical fidelity, cohort parity, perf, and shortlist validation (F-11, F-27, F-43)', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'varlens-export-fixes-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('F-11a: appends SV/CNV/STR columns when variant_type is set and keeps SNV columns unchanged', () => {
    expect(getExportColumns(undefined)).toBe(EXPORT_COLUMNS)
    expect(getExportColumns('snv')).toBe(EXPORT_COLUMNS)

    const svHeaders = getExportColumns('sv').map((c) => c.header)
    expect(svHeaders).toContain('SV Type')
    expect(svHeaders).toContain('SV Length')
    expect(svHeaders).toContain('SV VAF')

    const cnvHeaders = getExportColumns('cnv').map((c) => c.header)
    expect(cnvHeaders).toContain('Copy Number')
    expect(cnvHeaders).toContain('CNV Quality')

    const strHeaders = getExportColumns('str').map((c) => c.header)
    expect(strHeaders).toContain('Repeat ID')
    expect(strHeaders).toContain('Alt Copies')
    expect(strHeaders).toContain('STR Status')
  })

  it('F-11b: includes clinical filters in the info sheet', () => {
    const filters = {
      variant_type: 'sv',
      gene_symbol: 'BRCA1',
      inheritance_modes: ['de_novo', 'compound_het'],
      active_panel_ids: [3, 7],
      starred_only: true,
      has_comment: true,
      acmg_classifications: ['Pathogenic'],
      tag_ids: [11],
      search_query: 'frameshift',
      max_internal_af: 0.05
    }

    const rows = caseExportInfoRows('Case1', filters, { rowCount: 12, truncated: false })
    const map = new Map(rows.filter((r) => r.length === 2).map(([k, v]) => [k, v]))

    expect(map.get('Variant Type')).toBe('sv')
    expect(map.get('Inheritance Modes')).toBe('de_novo, compound_het')
    expect(map.get('Active Panel IDs')).toBe('3, 7')
    expect(map.get('Starred Only')).toBe('Yes')
    expect(map.get('Has Comment')).toBe('Yes')
    expect(map.get('ACMG Classifications')).toBe('Pathogenic')
    expect(map.get('Tag IDs')).toBe('11')
    expect(map.get('Search Query')).toBe('frameshift')
    expect(map.get('Max Internal AF')).toBe(0.05)
  })

  it('F-11c: exportPostgresVariants writes atomically and preserves pre-existing file on error or cancel', async () => {
    const targetPath = join(tmpDir, 'existing-report.csv')
    writeFileSync(targetPath, 'ORIGINAL_CLINICAL_REPORT\n', 'utf8')

    async function* failingRows(): AsyncGenerator<Record<string, unknown>> {
      yield { chr: '1', pos: 100, ref: 'A', alt: 'G' }
      throw new Error('pg stream dropped')
    }

    await expect(exportPostgresVariants(failingRows(), targetPath, {})).rejects.toThrow(
      'pg stream dropped'
    )
    expect(readFileSync(targetPath, 'utf8')).toBe('ORIGINAL_CLINICAL_REPORT\n')
    expect(readdirSync(tmpDir)).toEqual(['existing-report.csv'])

    async function* cancellableRows(): AsyncGenerator<Record<string, unknown>> {
      yield { chr: '1', pos: 100, ref: 'A', alt: 'G' }
      await cancelActiveExport()
      yield { chr: '1', pos: 200, ref: 'C', alt: 'T' }
    }

    const cancelled = await exportPostgresVariants(cancellableRows(), targetPath, {})
    expect(cancelled.cancelled).toBe(true)
    expect(readFileSync(targetPath, 'utf8')).toBe('ORIGINAL_CLINICAL_REPORT\n')
    expect(readdirSync(tmpDir)).toEqual(['existing-report.csv'])
  })

  it('F-11d: formats cohort_frequency consistently as percentage in CSV and renderer', async () => {
    expect(formatCellValue('cohort_frequency', 0.5)).toBe('50.0%')
    expect(formatCellValue('cohort_frequency', 1 / 3)).toBe('33.3%')

    const outCsv = join(tmpDir, 'cohort.csv')
    async function* cohortRows(): AsyncGenerator<Record<string, unknown>> {
      yield {
        chr: 'chr1',
        pos: 5,
        ref: 'A',
        alt: 'G',
        gene_symbol: 'TP53',
        carrier_count: 1,
        total_cases: 2,
        cohort_frequency: 0.5
      }
    }

    const result = await exportPostgresCohort(cohortRows(), outCsv, {})
    expect(result.success).toBe(true)
    const csv = readFileSync(outCsv, 'utf8')
    expect(csv).toContain(',1,2,50.0%,')
  })

  it('F-11f: SQLite cohort total_cases matches build+class denominator of cohort_frequency', () => {
    const db = new DatabaseService(':memory:')
    try {
      const c38a = db.cases.createCase('g38a', '/a.vcf', 1, 'GRCh38')
      const c38b = db.cases.createCase('g38b', '/b.vcf', 1, 'GRCh38')
      const c37 = db.cases.createCase('g37', '/c.vcf', 1, 'GRCh37')

      db.variants.insertVariantsBatch(c38a, [
        makeVariant({ chr: '1', pos: 100, ref: 'A', alt: 'G', gt_num: '0/1' })
      ])
      db.variants.insertVariantsBatch(c38b, [
        makeVariant({ chr: '1', pos: 200, ref: 'C', alt: 'T', gt_num: '0/1' })
      ])
      db.variants.insertVariantsBatch(c37, [
        makeVariant({ chr: '1', pos: 100, ref: 'A', alt: 'G', gt_num: '0/1' })
      ])
      db.cohortSummary.rebuild()

      const g38Rows = db.cohort.getCohortVariants({ genome_build: 'GRCh38', limit: 50 }).data
      const g37Rows = db.cohort.getCohortVariants({ genome_build: 'GRCh37', limit: 50 }).data

      for (const row of [...g38Rows, ...g37Rows]) {
        expect(row.carrier_count / row.total_cases).toBeCloseTo(row.cohort_frequency)
      }
      expect(g38Rows[0].total_cases).toBe(2)
      expect(g37Rows[0].total_cases).toBe(1)
    } finally {
      db.close()
    }
  })

  it('F-27c: compileExportQuery skips unused internal_af projection unless max_internal_af is active', async () => {
    const db = new DatabaseService(':memory:')
    try {
      const caseId = db.cases.createCase('export-case', '/e.vcf', 1, 'GRCh38')
      db.variants.insertVariantsBatch(caseId, [
        makeVariant({
          chr: '1',
          pos: 100,
          ref: 'A',
          alt: 'G',
          variant_type: 'sv',
          end_pos: 500,
          sv_type: 'DEL',
          sv_length: -400
        })
      ])

      const plain = db.variants.compileExportQuery({ case_id: caseId }, 1000)
      expect(plain.sql).not.toContain('internal_af')
      expect(plain.sql).not.toContain('cohort_variant_summary')

      const withAf = db.variants.compileExportQuery(
        { case_id: caseId, max_internal_af: 0.05 },
        1000
      )
      expect(withAf.sql).toContain('cohort_variant_summary')

      const withCarrierCap = db.variants.compileExportQuery(
        { case_id: caseId, carrier_count_max: 2 },
        1000
      )
      expect(withCarrierCap.sql).toContain('cohort_variant_summary')
      expect(() =>
        db.database.prepare(withCarrierCap.sql).all(...withCarrierCap.parameters)
      ).not.toThrow()

      const svCompiled = db.variants.compileExportQuery(
        { case_id: caseId, variant_type: 'sv' },
        1000
      )
      const outCsv = join(tmpDir, 'sv.csv')
      const res = await runExportPipeline({
        db: db.database,
        compiledSql: svCompiled.sql,
        compiledParams: svCompiled.parameters,
        outputFilePath: outCsv,
        format: 'csv',
        caseName: 'export-case',
        filters: { variant_type: 'sv' }
      })
      expect(res.rowCount).toBe(1)
      const lines = readFileSync(outCsv, 'utf8').trim().split('\r\n')
      expect(lines[0]).toContain('SV Type')
      expect(lines[1]).toContain('DEL')
    } finally {
      db.close()
    }
  })

  it('F-43b: web shortlist auto-route schema enforces tieBreakers sort-key allowlist', () => {
    const schema = AUTO_ROUTE_ARG_SCHEMAS['variants:shortlist']
    const baseAdHoc = {
      caseId: 1,
      adHocConfig: {
        baseFilters: {},
        topN: 20,
        rankConfig: {
          weights: { impact: 1, pathogenicity: 1, rarity: 1, clinvar: 1, phenotype: 1 }
        }
      }
    }

    const rejected = schema.safeParse([
      {
        ...baseAdHoc,
        adHocConfig: {
          ...baseAdHoc.adHocConfig,
          tieBreakers: [{ key: 'not_a_real_column', order: 'desc' }]
        }
      }
    ])
    expect(rejected.success).toBe(false)

    const accepted = schema.safeParse([
      {
        ...baseAdHoc,
        adHocConfig: {
          ...baseAdHoc.adHocConfig,
          tieBreakers: [
            { key: 'cadd', order: 'desc' },
            { key: 'sv.vaf', order: 'desc' }
          ]
        }
      }
    ])
    expect(accepted.success).toBe(true)
  })
})
