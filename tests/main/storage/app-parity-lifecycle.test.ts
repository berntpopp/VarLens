/**
 * What happens to a case after its import, through the whole application on both
 * backends: the awkward values real files carry (blank numbers, several ALT
 * alleles, very long alleles), a chosen transcript, and a case overwritten by a
 * batch import. Expected values are spelled out, so both backends must agree.
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { APP_BACKENDS, runBurden, type AppBackend } from '../../utils/app-backends'
import { unwrapIpcResult } from '../../../src/shared/types/errors'
import type { Variant, VariantFilter } from '../../../src/shared/types/database'

/** Pseudo-random bases: a repeat would compress below the index row limits. */
function bases(length: number): string {
  let seed = 7
  return Array.from({ length }, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return 'ACGT'[(seed >> 16) & 3]
  }).join('')
}
const LONG = `A${bases(12_000)}`

const CSQ = 'Allele|Consequence|IMPACT|SYMBOL|Feature|HGVSc|MANE_SELECT|gnomADe_AF|CADD_PHRED'
const vcf = (rows: string[][]): string =>
  [
    '##fileformat=VCFv4.2',
    '##reference=GRCh38',
    '##contig=<ID=chr1,length=248956422>',
    `##INFO=<ID=CSQ,Number=.,Type=String,Description="Format: ${CSQ}">`,
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
    ...rows.map((row) => row.join('\t'))
  ].join('\n') + '\n'

const VCF = vcf([
  // Two ALT alleles, each with its own annotation.
  [
    'chr1',
    '1000',
    '.',
    'A',
    'G,T',
    '50',
    'PASS',
    'CSQ=G|missense_variant&splice_region_variant|MODERATE|GMULTI|T1|T1:c.1A>G||0.01|20,' +
      'T|stop_gained|HIGH|GMULTI|T1|T1:c.1A>T||.|35',
    'GT',
    '1/2'
  ],
  // Two transcripts of one allele: T2 is the MANE transcript.
  [
    'chr1',
    '2000',
    '.',
    'C',
    'T',
    '50',
    'PASS',
    'CSQ=T|stop_gained&splice_region_variant|HIGH|GTX|T3|T3:c.5C>T||0|30,' +
      'T|intron_variant|MODIFIER|GTXB|T2|T2:c.9C>T|NM_1|0|30',
    'GT',
    '0/1'
  ],
  [
    'chr1',
    '3000',
    '.',
    'A',
    LONG,
    '50',
    'PASS',
    `CSQ=${LONG.slice(1)}|frameshift_variant|HIGH|GLONG|T4|||.|.`,
    'GT',
    '0/1'
  ]
])

const JSON_VARIANTS = [
  { pos: 5000, ref: 'A', alt: 'G', gene_symbol: 'GBLANK', cadd: '', gnomad_af: '.', qual: ' ' },
  { pos: 5100, ref: 'A', alt: 'G', gene_symbol: 'GTEXT', cadd: '25.5', gnomad_af: '0', qual: '99' },
  { pos: 5200, ref: 'A', alt: LONG, gene_symbol: 'GLONG', cadd: 12, gnomad_af: null, qual: null }
].map((v) => ({
  chr: 'chr1',
  gt_num: '0/1',
  func: 'missense_variant',
  consequence: 'MODERATE',
  hpo_sim_score: '.',
  ...v
}))
const json = (variants: unknown[]): string => JSON.stringify({ samples: { S1: { variants } } })

type Filter = Omit<VariantFilter, 'case_id'>

describe.each(APP_BACKENDS)('a case from import to deletion: %s', (_name, start) => {
  let app: AppBackend
  let dir: string

  const write = (name: string, content: string): string => {
    const file = join(dir, name)
    writeFileSync(file, content)
    return file
  }
  const query = async (caseId: number, filters: Filter = {}): Promise<Variant[]> =>
    unwrapIpcResult(
      await app.api.variants.query(caseId, filters, 0, 100, [{ key: 'pos', order: 'asc' }])
    ).data
  const found = async (caseId: number, filters: Filter): Promise<string[]> =>
    (await query(caseId, filters)).map((v) => `${v.pos}${v.alt.length > 9 ? 'long' : v.alt}`).sort()
  const cohort = async (params: Record<string, unknown> = {}) =>
    unwrapIpcResult(
      await app.api.cohort.getVariants({
        genome_build: 'GRCh38',
        sort_by: 'pos',
        sort_order: 'asc',
        limit: 100,
        ...params
      })
    ).data

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-app-lifecycle-'))
    app = await start()
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('blank numbers, several ALT alleles and a long allele', async () => {
    const { caseId } = await app.importFile(write('blank.json', json(JSON_VARIANTS)), 'json')
    const { caseId: vcfCase } = await app.importFile(write('alleles.vcf', VCF), 'vcf')

    const numbers = (rows: Variant[]) =>
      rows.map((v) => [v.pos, v.alt.length, v.gnomad_af, v.cadd, v.qual, v.hpo_sim_score])
    expect(numbers(await query(caseId))).toEqual([
      [5000, 1, null, null, null, null],
      [5100, 1, 0, 25.5, 99, null],
      [5200, LONG.length, null, 12, null, null]
    ])
    expect((await query(vcfCase)).map((v) => [v.pos, v.alt.length, v.gt_num, v.func])).toEqual([
      [1000, 1, expect.any(String), 'missense_variant&splice_region_variant'],
      [1000, 1, expect.any(String), 'stop_gained'],
      [2000, 1, '0/1', 'intron_variant'],
      [3000, LONG.length, '0/1', 'frameshift_variant']
    ])

    // Filter and search: a missing value passes a limit and a minimum alike.
    expect(await found(caseId, { gnomad_af_max: 0 })).toEqual(['5000G', '5100G', '5200long'])
    expect(await found(caseId, { cadd_min: 20 })).toEqual(['5000G', '5100G'])
    expect(await found(caseId, { search_query: 'NOT GLONG' })).toEqual(['5000G', '5100G'])
    expect(await found(vcfCase, { search_query: 'GMULTI', cadd_min: 30 })).toEqual(['1000T'])
    expect(await found(vcfCase, { search_query: 'chr1:3000' })).toEqual(['3000long'])

    // Annotate the long allele; every table and file finds it by that annotation.
    const long = (await query(caseId, { search_query: 'GLONG' }))[0]
    unwrapIpcResult(
      await app.api.annotations.upsertGlobal(
        long.chr,
        long.pos,
        long.ref,
        long.alt,
        { starred: true, acmg_classification: 'Pathogenic' },
        'GRCh38'
      )
    )
    unwrapIpcResult(
      await app.api.annotations.upsertPerCase(caseId, long.id, {
        starred: true,
        per_case_comment: 'long allele'
      })
    )
    expect(await found(caseId, { starred_only: true })).toEqual(['5200long'])
    expect(await found(caseId, { has_comment: true })).toEqual(['5200long'])
    const starred = await cohort({ starred_only: true })
    expect(starred.map((v) => [v.pos, v.alt === LONG, v.carrier_count])).toEqual([[5200, true, 1]])

    const caseFile = await app.exportCase(caseId, { starred_only: true })
    expect(caseFile.rows.map((r) => r['Alternate'])).toEqual([LONG])
    const cohortFile = await app.exportCohort({ cadd_min: 20, genome_build: 'GRCh38' })
    const cohortTable = await cohort({ cadd_min: 20 })
    expect(cohortFile.rows.map((r) => r['Position']).sort()).toEqual(
      cohortTable.map((v) => v.pos).sort()
    )

    // Deletion takes the case's rows and carriers, nothing of the other case.
    unwrapIpcResult(await app.api.cases.delete(caseId))
    expect((await cohort()).map((v) => v.pos)).toEqual([1000, 1000, 2000, 3000])
    expect(await query(vcfCase)).toHaveLength(4)
    unwrapIpcResult(await app.api.cases.delete(vcfCase))
    expect(await cohort()).toEqual([])
    expect(unwrapIpcResult(await app.api.cases.list())).toEqual([])
  })

  it('a transcript chosen with "Use" is what every screen then reads', async () => {
    const file = write('transcripts.vcf', VCF)
    const { caseId } = await app.importFile(file, 'tx')
    const { caseId: other } = await app.importFile(file, 'tx2')
    const stopGained: Filter = { funcs: ['stop_gained'], gene_symbol: 'GTX' }
    expect(await found(caseId, stopGained)).toEqual([])
    const before = (await query(caseId, { search_query: 'GTXB' }))[0]
    expect(before.func).toBe('intron_variant')

    unwrapIpcResult(await app.api.transcripts.switch(before.id, 'T3'))

    expect(await found(caseId, stopGained)).toEqual(['2000T'])
    expect(await found(caseId, { consequences: ['HIGH'] })).toContain('2000T')
    expect(await found(caseId, { search_query: 'GTXB' })).toEqual([])
    const column = async (columnKey: string) =>
      unwrapIpcResult(await app.api.variants.columnMeta({ caseId, columnKey })).distinctValues
    expect(await column('func')).toContain('stop_gained&splice_region_variant')
    expect(await column('gene_symbol')).toContain('GTX')
    const options = unwrapIpcResult(await app.api.variants.getFilterOptions(caseId))
    expect(options.funcs).toContain('stop_gained&splice_region_variant')

    const cohortRow = (await cohort()).filter((v) => v.pos === 2000)
    expect(cohortRow.map((v) => [v.gene_symbol, v.func, v.carrier_count])).toEqual([
      ['GTX', 'stop_gained&splice_region_variant', 2]
    ])

    const shortlist = unwrapIpcResult(
      await app.api.variants.shortlist({
        caseId,
        adHocConfig: {
          baseFilters: { funcs: ['stop_gained'] },
          topN: 10,
          rankConfig: {
            weights: { impact: 1, pathogenicity: 0, rarity: 0, clinvar: 0, phenotype: 0 }
          }
        }
      })
    )
    expect(shortlist.rows.map((r) => [r.pos, r.transcript]).sort()).toEqual([
      [1000, 'T1'],
      [2000, 'T3']
    ])
    const exported = await app.exportCase(caseId, stopGained)
    expect(exported.rows.map((r) => [r['Gene'], r['Transcript'], r['cDNA']])).toEqual([
      ['GTX', 'T3', 'T3:c.5C>T']
    ])
    const burden = await runBurden(app, [caseId], [other], { funcs: ['stop_gained'] })
    expect(burden.results.map((r) => r.gene_symbol).sort()).toEqual(['GMULTI', 'GTX'])
  })

  it('an allele over the Excel cell limit is marked as shortened, never just cut', async () => {
    const alt = `A${bases(40_000)}`
    const file = write('huge.json', json([{ ...JSON_VARIANTS[2], pos: 7000, alt }]))
    const { caseId } = await app.importFile(file, 'huge')
    const only: Filter = { gene_symbol: 'GLONG' }
    const cells = (sheet: Awaited<ReturnType<AppBackend['exportCase']>>) => {
      const row = sheet.rows.find((r) => Number(r['Position']) === 7000)
      return [row?.['Alternate'], sheet.info['Shortened Cells']].map(String)
    }

    for (const sheet of [
      await app.exportCase(caseId, only),
      await app.exportCohort({ gene_symbol: 'GLONG', genome_build: 'GRCh38' })
    ]) {
      const [cell, note] = cells(sheet)
      expect(cell).toMatch(/^\[Shortened from 40,001 characters\] A[ACGT]+$/)
      expect(cell).toHaveLength(32_767)
      expect(note).toMatch(/^1 cell\(s\)/)
    }
  })

  it('an overwritten case keeps what belongs to the variant, not to the case', async () => {
    const { api } = app
    const file = write('Fam1.json', json(JSON_VARIANTS))
    const { caseId } = await app.importFile(file, 'Fam1')
    const v = (await query(caseId))[1]
    const key = [v.chr, v.pos, v.ref, v.alt] as const
    unwrapIpcResult(await api.annotations.upsertGlobal(...key, { global_comment: 'g' }, 'GRCh38'))
    unwrapIpcResult(
      await api.annotations.upsertPerCase(caseId, v.id, { starred: true, per_case_comment: 'c' })
    )
    const tag = unwrapIpcResult(await api.tags.create('check', '#112233'))
    unwrapIpcResult(await api.tags.assignVariantTag(caseId, v.id, tag.id))
    const group = unwrapIpcResult(await api.caseMetadata.createCohort('family'))
    unwrapIpcResult(await api.caseMetadata.assignCohort(caseId, group.id))
    unwrapIpcResult(await api.caseMetadata.upsert(caseId, { affected_status: 'affected' }))
    unwrapIpcResult(await api.caseMetadata.assignHpoTerm(caseId, 'HP:0000001', 'All'))
    const panel = unwrapIpcResult(await api.panels.create({ name: 'panel' }))
    unwrapIpcResult(await api.panels.activate(caseId, panel.id, 0))
    unwrapIpcResult(await api.caseComments.create(caseId, 'Interpretation', 'text'))

    const run = await app.batchImport([file], 'overwrite')
    expect(run).toMatchObject({ succeeded: 1, failed: 0, skipped: 0 })

    const cases = unwrapIpcResult(await api.cases.list()).filter((c) => c.name === 'Fam1')
    expect(cases).toHaveLength(1)
    const fresh = cases[0].id
    expect(fresh).not.toBe(caseId)
    const kept = unwrapIpcResult(await api.annotations.getForVariant(fresh, ...key))
    const summary = {
      global: kept.global?.global_comment ?? null,
      perCase: kept.perCase ?? null,
      tags: await found(fresh, { tag_ids: [tag.id] }),
      tagUse: unwrapIpcResult(await api.tags.getUsageCount(tag.id)),
      cohorts: unwrapIpcResult(await api.caseMetadata.getCaseCohorts(fresh)).map((c) => c.name),
      affected: unwrapIpcResult(await api.caseMetadata.get(fresh))?.affected_status ?? null,
      hpo: unwrapIpcResult(await api.caseMetadata.getHpoTerms(fresh)).length,
      panels: unwrapIpcResult(await api.panels.activeForCase(fresh)).length,
      comments: unwrapIpcResult(await api.caseComments.list(fresh)).length,
      starred: (await cohort({ starred_only: true })).filter((r) => r.pos === v.pos).length,
      commented: (await cohort({ has_comment: true })).map((r) => r.pos)
    }
    expect(summary).toEqual({
      global: 'g',
      perCase: null,
      tags: [],
      tagUse: 0,
      cohorts: [],
      affected: null,
      hpo: 0,
      panels: 0,
      comments: 0,
      starred: 0,
      commented: [5100]
    })
  })
})
