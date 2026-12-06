import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseVcfHeaderFromLines } from '../../../src/main/import/vcf/vcf-header-parser'
import { parseVcfLine } from '../../../src/main/import/vcf/vcf-line-parser'
import { mapVcfRecord } from '../../../src/main/import/vcf/VcfMapper'
import { DEFAULT_INFO_FIELD_MAPPINGS } from '../../../src/main/import/vcf/info-field-registry'
import { extractStrFields, extractSvFields } from '../../../src/main/import/vcf/extension-parsers'
import { scoreStr } from '../../../src/main/services/scoring/score-str'
import { FastaIndexedReader } from '../../../src/main/import/vcf/FastaIndexedReader'
import { FieldMapper } from '../../../src/main/import/transforms/FieldMapper'
import { ObjectFormatMapper } from '../../../src/main/import/transforms/ObjectFormatMapper'
import { leftAlignAlleles } from '../../../src/shared/utils/trim-alleles'

describe('Clinical import & normalization regressions (F-05, F-10, F-32, F-35)', () => {
  it('computes multiallelic 1/2 allele balance against full unsplit AD total (F-05)', () => {
    const header = parseVcfHeaderFromLines([
      '##fileformat=VCFv4.2',
      '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
      '##FORMAT=<ID=AD,Number=R,Type=Integer,Description="Allelic depths">',
      '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
      '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1'
    ])
    const record = parseVcfLine(
      'chr1\t1000\t.\tA\tG,T\t99\tPASS\t.\tGT:AD:DP\t1/2:0,20,25:45',
      header.samples
    )
    expect(record).not.toBeNull()
    const mapped = mapVcfRecord(record!, header, 'S1', DEFAULT_INFO_FIELD_MAPPINGS, null)
    expect(mapped).toHaveLength(2)
    expect(mapped[0].alt).toBe('G')
    expect(mapped[0].ab).toBeCloseTo(20 / 45)
    expect(mapped[1].alt).toBe('T')
    expect(mapped[1].ab).toBeCloseTo(25 / 45)
  })

  it('normalizes VCF "." sentinel to null in SV/STR extension fields so STR scoring does not treat Disease="." as known (F-10)', () => {
    const sv = extractSvFields(
      new Map([
        ['COVERAGE', '.'],
        ['STRAND', '.'],
        ['EVENT', '.'],
        ['MATEID', '.']
      ]),
      new Map()
    )
    expect(sv.coverage).toBeNull()
    expect(sv.strand).toBeNull()
    expect(sv.event_id).toBeNull()
    expect(sv.mate_id).toBeNull()

    const str = extractStrFields(
      new Map([
        ['REPID', '.'],
        ['RU', '.'],
        ['STR_STATUS', '.'],
        ['Disease', '.'],
        ['InheritanceMode', '.']
      ]),
      new Map([
        ['REPCN', '.'],
        ['SO', '.'],
        ['REPCI', '.']
      ])
    )
    expect(str.disease).toBeNull()
    expect(str.str_status).toBeNull()
    expect(str.alt_copies).toBeNull()

    const scored = scoreStr(
      {
        id: 1,
        case_id: 1,
        chr: 'chr4',
        pos: 3074876,
        ref: 'C',
        alt: '<STR>',
        variant_type: 'str',
        gene_symbol: 'UNKNOWN',
        consequence: null,
        func: null,
        clinvar: null,
        gnomad_af: null,
        cadd: null,
        gt_num: '0/1',
        str_status: str.str_status,
        str_disease: str.disease,
        str_normal_max: null,
        str_pathologic_min: null,
        str_alt_copies: str.alt_copies
      } as never,
      { weights: { impact: 1, pathogenicity: 1, rarity: 1, clinvar: 1, phenotype: 1 } } as never
    )
    expect(scored.pathogenicity).toBeLessThan(1)
  })

  it('classifies JSON-imported indels as variant_type="indel" and SNVs as "snv" (F-32)', async () => {
    const collect = async (
      stream: FieldMapper | ObjectFormatMapper,
      rows: unknown[]
    ): Promise<Array<Record<string, unknown>>> => {
      const out: Array<Record<string, unknown>> = []
      stream.on('data', (d) => out.push(d as Record<string, unknown>))
      for (const r of rows) stream.write(r)
      stream.end()
      await new Promise<void>((resolve, reject) => {
        stream.on('end', resolve)
        stream.on('error', reject)
      })
      return out
    }

    const objRows = await collect(new ObjectFormatMapper(), [
      { value: { chr: '1', pos: 100, ref: 'ATG', alt: 'A' } },
      { value: { chr: '1', pos: 200, ref: 'A', alt: 'G' } }
    ])
    expect(objRows.map((r) => r.variant_type)).toEqual(['indel', 'snv'])

    const colRows = await collect(
      new FieldMapper({
        dictionaries: { gene: {}, consequence: {}, clinvar: {}, func: {}, moi: {}, hpo: {} },
        columnIndices: { CHR: 0, POS: 1, REF: 2, ALT: 3 } as never
      }),
      [
        { value: ['1', 100, 'ATG', 'A'] },
        { value: ['1', 200, 'A', 'G'] }
      ]
    )
    expect(colRows.map((r) => r.variant_type)).toEqual(['indel', 'snv'])
  })

  it('normalizes lowercase alleles and aliases chrM <-> MT in FastaIndexedReader (F-35)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-fai-'))
    try {
      const faPath = join(dir, 'ref.fa')
      writeFileSync(faPath, '>chrM\nCAAATG\n')
      writeFileSync(`${faPath}.fai`, 'chrM\t6\t6\t6\t7\n')

      const reader = new FastaIndexedReader(faPath)
      expect(reader.fetch('MT', 1, 6)).toBe('CAAATG')
      expect(reader.fetch('chrMT', 1, 6)).toBe('CAAATG')
      expect(reader.fetch('M', 1, 6)).toBe('CAAATG')
      expect(leftAlignAlleles(3, 'aa', 'a', reader.windowForContig('MT'))).toEqual({
        pos: 1,
        ref: 'CA',
        alt: 'C'
      })
      reader.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
