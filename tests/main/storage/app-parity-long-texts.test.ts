/**
 * Texts far longer than a PostgreSQL index entry (2,704 bytes), through the
 * whole application on both backends. SnpEff joins every gene of a
 * multi-megabase deletion with `&`; such a gene list used to fail the whole
 * PostgreSQL import, and any other text of a file could do the same.
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { APP_BACKENDS, runBurden, type AppBackend } from '../../utils/app-backends'
import { randomText } from '../../utils/random-bases'
import { unwrapIpcResult } from '../../../src/shared/types/errors'
import type { Variant, VariantFilter } from '../../../src/shared/types/database'

const LENGTH = 12_000
const letters = randomText(LENGTH, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 3)
const GENES = Array.from({ length: LENGTH / 8 }, (_, i) => `G${letters.slice(i * 6, i * 6 + 6)}`)
const GENE_LIST = GENES.join('&')
/** Same first 11,000 characters: a key or an order by prefix alone would mix them up. */
const SIBLING_LIST = `${GENE_LIST.slice(0, 11_000)}&GSIBLING`
const LAST_GENE = GENES[GENES.length - 1]

const SV_VCF =
  [
    '##fileformat=VCFv4.2',
    '##reference=GRCh38',
    '##contig=<ID=chr1,length=248956422>',
    '##INFO=<ID=SVTYPE,Number=1,Type=String,Description="Type">',
    '##INFO=<ID=END,Number=1,Type=Integer,Description="End">',
    '##INFO=<ID=ANN,Number=.,Type=String,Description="Functional annotations: \'Allele | Annotation | Annotation_Impact | Gene_Name | Gene_ID | Feature_Type | Feature_ID | Transcript_BioType | Rank | HGVS.c | HGVS.p | cDNA.pos / cDNA.length | CDS.pos / CDS.length | AA.pos / AA.length | Distance | ERRORS / WARNINGS / INFO\'">',
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
    ...(
      [
        [1000, 4_000_000, GENE_LIST],
        [2000, 5_000_000, SIBLING_LIST],
        [3000, 3500, 'GSHORT']
      ] as const
    ).map(
      ([pos, end, genes]) =>
        `chr1\t${pos}\t.\tN\t<DEL>\t50\tPASS\tSVTYPE=DEL;END=${end};` +
        `ANN=<DEL>|transcript_ablation|HIGH|${genes}|${genes}|gene_variant|T1|protein_coding||||||||\tGT\t0/1`
    )
  ].join('\n') + '\n'

type Filter = Omit<VariantFilter, 'case_id'>

describe.each(APP_BACKENDS)('texts longer than an index entry: %s', (_name, start) => {
  let app: AppBackend
  let dir: string

  const write = (name: string, content: string): string => {
    const file = join(dir, name)
    writeFileSync(file, content)
    return file
  }
  const query = async (caseId: number, filters: Filter = {}, key = 'pos'): Promise<Variant[]> =>
    unwrapIpcResult(await app.api.variants.query(caseId, filters, 0, 100, [{ key, order: 'asc' }]))
      .data
  const found = async (caseId: number, filters: Filter): Promise<number[]> =>
    (await query(caseId, filters)).map((v) => v.pos)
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
    dir = mkdtempSync(join(tmpdir(), 'varlens-app-long-texts-'))
    app = await start()
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('a deletion with thousands of genes, from import to deletion', async () => {
    const file = write('sv.vcf', SV_VCF)
    const { caseId } = await app.importFile(file, 'sv')
    const { caseId: other } = await app.importFile(file, 'sv2')
    const genes = [GENE_LIST, SIBLING_LIST, 'GSHORT']
    expect((await query(caseId)).map((v) => v.gene_symbol)).toEqual(genes)

    // Gene filters of the case: a gene inside the list, and the whole text.
    expect(await found(caseId, { gene_symbol: LAST_GENE })).toEqual([1000])
    expect(await found(caseId, { gene_symbol: 'GSIBLING' })).toEqual([2000])
    expect(await found(caseId, { search_query: 'GSHORT' })).toEqual([3000])
    const equals = (value: string): Filter => ({
      column_filters: { gene_symbol: { operator: '=', value } }
    })
    expect(await found(caseId, equals(GENE_LIST))).toEqual([1000])
    expect(await found(caseId, equals(GENE_LIST.slice(0, 11_000)))).toEqual([])
    const oneOf = { gene_symbol: { operator: 'in' as const, value: [SIBLING_LIST, 'GSHORT'] } }
    expect(await found(caseId, { column_filters: oneOf })).toEqual([2000, 3000])

    // Sorted by the whole text, in the case and in the cohort.
    const order = [...genes].sort()
    expect((await query(caseId, {}, 'gene_symbol')).map((v) => v.gene_symbol)).toEqual(order)
    const byGene = await cohort({ sort_by: 'gene_symbol' })
    expect(byGene.map((v) => [v.gene_symbol, v.carrier_count])).toEqual(order.map((g) => [g, 2]))
    expect((await cohort({ gene_symbol: LAST_GENE })).map((v) => v.pos)).toEqual([1000])
    expect((await cohort({ column_filters: oneOf })).map((v) => v.pos)).toEqual([2000, 3000])

    const genesTable = async () =>
      unwrapIpcResult(await app.api.cohort.getGeneBurden())
        .map((g) => [g.gene_symbol, g.unique_variant_count, g.affected_case_count])
        .sort()
    expect(await genesTable()).toEqual(order.map((g) => [g, 1, 2]))
    const burden = await runBurden(app, [caseId], [other], {})
    expect(burden.results.map((r) => r.gene_symbol).sort()).toEqual(order)

    const shortlist = unwrapIpcResult(
      await app.api.variants.shortlist({
        caseId,
        adHocConfig: {
          baseFilters: {},
          topN: 10,
          rankConfig: {
            weights: { impact: 1, pathogenicity: 0, rarity: 0, clinvar: 0, phenotype: 0 }
          }
        }
      })
    )
    expect(shortlist.rows.map((r) => r.gene_symbol).sort()).toEqual(order)

    const caseFile = await app.exportCase(caseId, { gene_symbol: LAST_GENE })
    expect(caseFile.rows.map((r) => r['Gene'])).toEqual([GENE_LIST])
    const cohortFile = await app.exportCohort({ gene_symbol: LAST_GENE, genome_build: 'GRCh38' })
    expect(cohortFile.rows.map((r) => r['Position'])).toEqual([1000])

    unwrapIpcResult(await app.api.cases.delete(other))
    expect(await genesTable()).toEqual(order.map((g) => [g, 1, 1]))
    unwrapIpcResult(await app.api.cases.delete(caseId))
    expect(await genesTable()).toEqual([])
    expect(await cohort()).toEqual([])
  }, 60_000)

  it('every text of a variant and its transcript', async () => {
    const text = (seed: number): string => randomText(LENGTH, 'abcdefghijklmnopqrstuvwxyz', seed)
    const texts = {
      gene_symbol: text(11),
      func: text(12),
      transcript: text(14),
      cdna: text(15),
      aa_change: text(16),
      clinvar: text(17),
      omim_mim_number: text(18),
      hpo_match: text(19)
    }
    const content = JSON.stringify({
      samples: {
        S1: { variants: [{ chr: 'chr1', pos: 10, ref: 'A', alt: 'G', gt_num: '0/1', ...texts }] }
      }
    })
    const { caseId } = await app.importFile(write('texts.json', content), 'texts')
    const stored = (await query(caseId))[0]
    expect(stored).toMatchObject(texts)
    expect((await cohort()).map((v) => [v.gene_symbol, v.func])).toEqual([
      [texts.gene_symbol, texts.func]
    ])

    // Choosing another transcript stores both, the long one unchanged; twice is still once.
    const chosen = {
      transcript_id: text(22),
      gene_symbol: text(21),
      consequence: 'LOW' as const,
      func: null,
      cdna: null,
      aa_change: null,
      hpo_sim_score: null,
      moi: null,
      is_selected: 1
    }
    for (let i = 0; i < 2; i++) {
      unwrapIpcResult(await app.api.transcripts.insertAndSwitch(stored.id, chosen))
    }
    expect((await cohort()).map((v) => v.gene_symbol)).toEqual([chosen.gene_symbol])
    const transcripts = unwrapIpcResult(await app.api.transcripts.list(stored.id))
    expect(transcripts.map((t) => t.transcript_id).sort()).toEqual(
      [texts.transcript, chosen.transcript_id].sort()
    )
    unwrapIpcResult(await app.api.cases.delete(caseId))
  }, 60_000)

  it('the texts of a repeat expansion', async () => {
    const [unit, locus, disease] = [31, 32, 33].map((seed) => randomText(LENGTH, 'ACGTacgt', seed))
    const vcf =
      SV_VCF.split('\n')
        .filter((line) => line.startsWith('#'))
        .join('\n') +
      `\nchr1\t9000\t.\tN\t<STR40>\t50\tPASS\tSVTYPE=STR;END=9100;REF=10;RU=${unit};VARID=${locus};REPID=${locus};Disease=${disease}\tGT\t0/1\n`
    const { caseId } = await app.importFile(write('str.vcf', vcf), 'str')
    expect(await query(caseId, { variant_type: 'str' })).toMatchObject([
      { _str_repeat_id: locus, _str_disease: disease }
    ])
    const byDisease = { 'str.disease': { operator: 'like' as const, value: disease.slice(-50) } }
    expect(await found(caseId, { column_filters: byDisease })).toEqual([9000])
    unwrapIpcResult(await app.api.cases.delete(caseId))
  }, 60_000)

  it('a gene list larger than a full-text entry', async () => {
    // Just below the 1 MB that the importers take for one record. With their
    // positions these words need more than the 1 MB that a tsvector holds.
    const many = Array.from({ length: 90_000 }, (_, i) => `GENE${i}`)
    const variants = [many.join('&'), 'GSHORT', null].map((gene_symbol, i) => ({
      ...{ chr: 'chr1', pos: (i + 1) * 1000, ref: 'N', alt: '<DEL>', gt_num: '0/1' },
      gene_symbol
    }))
    const file = write('many.json', JSON.stringify({ samples: { S1: { variants } } }))
    const { caseId, variantCount } = await app.importFile(file, 'many genes')
    expect(variantCount).toBe(3)

    const last = many[many.length - 1]
    for (const gene of [many[0], last]) {
      expect(await found(caseId, { gene_symbol: gene })).toEqual([1000])
      expect(await found(caseId, { search_query: gene })).toEqual([1000])
      expect((await cohort({ gene_symbol: gene })).map((v) => v.pos)).toEqual([1000])
      expect((await cohort({ search_term: gene })).map((v) => v.pos)).toEqual([1000])
    }
    expect(await found(caseId, { search_query: `NOT ${last}` })).toEqual([2000, 3000])
    unwrapIpcResult(await app.api.cases.delete(caseId))
    expect(await cohort()).toEqual([])
  }, 60_000)

  it('refuses a case name no index could hold', async () => {
    const file = write('name.vcf', SV_VCF)
    await expect(app.importFile(file, 'n'.repeat(256))).rejects.toThrow()
  })

  it('skips a row whose chromosome name no index could hold, and keeps the rest', async () => {
    const contig = randomText(LENGTH, 'abcdefghijklmnopqrstuvwxyz', 41)
    const vcf = SV_VCF.replace('chr1\t1000', `${contig}\t1000`)
    const { caseId } = await app.importFile(write('contig.vcf', vcf), 'contig vcf')
    expect(await found(caseId, {})).toEqual([2000, 3000])
    const row = { chr: 'chr1', pos: 10, ref: 'A', alt: 'G', gt_num: '0/1' }
    const json = JSON.stringify({ samples: { S1: { variants: [row, { ...row, chr: contig }] } } })
    const { caseId: jsonCase } = await app.importFile(write('contig.json', json), 'contig json')
    expect(await query(jsonCase)).toMatchObject([{ chr: 'chr1', pos: 10 }])
  }, 60_000)
})
