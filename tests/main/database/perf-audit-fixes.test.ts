import { describe, expect, it, vi } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import { readInfoValue } from '../../../src/shared/filters/info-value'
import { splitAlleleForSample } from '../../../src/main/import/vcf/vcf-allele-splitter'
import { parseAnnotationsForAlleles } from '../../../src/main/import/vcf/vcf-annotation-parser'
import type { VcfHeader, VcfRawRecord } from '../../../src/main/import/vcf/types'
import { makeVariant } from '../../utils/make-variant'

describe('performance audit fixes (F-24, F-25, F-26, F-39)', () => {
  it('F-26: readInfoValue caches last parsed info_json string across sequential key lookups', () => {
    const spy = vi.spyOn(JSON, 'parse')
    const json = '{"DP":"42","AF":"0.001","CLNSIG":"Pathogenic","MQ":"60"}'

    expect(readInfoValue(json, 'DP').num).toBe(42)
    expect(readInfoValue(json, 'AF').num).toBe(0.001)
    expect(readInfoValue(json, 'CLNSIG').text).toBe('Pathogenic')
    expect(readInfoValue(json, 'MQ').num).toBe(60)
    expect(readInfoValue(json, 'ABSENT').present).toBe(false)
    expect(spy).toHaveBeenCalledTimes(1)

    // Different JSON string invalidates 1-entry cache
    expect(readInfoValue('{"DP":"10"}', 'DP').num).toBe(10)
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
  })

  it('F-24: single-pass computeAllColumnMetas computes exact unsigned min/max, REAL text formatting, and caches hits', () => {
    const db = new DatabaseService(':memory:')
    try {
      const caseId = db.cases.createCase('perf-case', '/p.vcf', 2, 'GRCh38')
      db.variants.insertVariantsBatch(caseId, [
        makeVariant({
          chr: '1',
          pos: 100,
          ref: 'A',
          alt: 'G',
          gene_symbol: 'BRCA1',
          cadd: 25.5,
          sv_length: -1500
        }),
        makeVariant({
          chr: '1',
          pos: 200,
          ref: 'C',
          alt: 'T',
          gene_symbol: 'TP53',
          cadd: 35,
          sv_length: 500
        })
      ])

      const first = db.variants.getAllColumnMetas(caseId)
      const caddMeta = first.find((m) => m.key === 'cadd')
      const svLenMeta = first.find((m) => m.key === 'sv_length')
      expect(caddMeta).toMatchObject({
        min: 25.5,
        max: 35,
        distinctCount: 2,
        distinctValues: ['25.5', '35.0']
      })
      expect(svLenMeta).toMatchObject({ min: 500, max: 1500, distinctCount: 2 })

      // Repeated read with no DB mutations returns cached array
      expect(db.variants.getAllColumnMetas(caseId)).toBe(first)

      // Inserting a new variant into the case invalidates the cache
      db.variants.insertBatch(
        [makeVariant({ chr: '1', pos: 300, ref: 'G', alt: 'A', cadd: 40 })],
        caseId
      )
      const second = db.variants.getAllColumnMetas(caseId)
      expect(second).not.toBe(first)
      expect(second.find((m) => m.key === 'cadd')?.max).toBe(40)
    } finally {
      db.close()
    }
  })

  it('F-25: single-allelic splitAlleleForSample reuses INFO map when no A/R rewriting needed', () => {
    const info = new Map([
      ['DP', '50'],
      ['AF', '0.01'],
      ['AD', '20,30']
    ])
    const infoDefs = new Map([
      ['DP', { id: 'DP', number: '1', type: 'Integer', description: '' }],
      ['AF', { id: 'AF', number: 'A', type: 'Float', description: '' }],
      ['AD', { id: 'AD', number: 'R', type: 'Integer', description: '' }]
    ])
    const record: VcfRawRecord = {
      chrom: 'chr1',
      pos: 100,
      id: '.',
      ref: 'A',
      alt: ['G'],
      qual: 99,
      filter: 'PASS',
      info,
      format: ['GT', 'DP'],
      samples: new Map([['S1', ['0/1', '50']]])
    }
    const split = splitAlleleForSample(record, infoDefs, new Map(), 0, 'S1')
    expect(split.info).toBe(info)
  })

  it('F-25: parseAnnotationsForAlleles picks best CSQ transcript without allocating Maps for losing transcripts', () => {
    const csqFields = [
      'Allele',
      'Consequence',
      'IMPACT',
      'SYMBOL',
      'Feature',
      'BIOTYPE',
      'HGVSc',
      'HGVSp',
      'CANONICAL',
      'MANE_SELECT',
      'CADD_PHRED'
    ]
    const header: VcfHeader = {
      fileformat: 'VCFv4.2',
      samples: ['S1'],
      contigs: new Map(),
      infoDefs: new Map(),
      formatDefs: new Map(),
      annotationType: 'csq',
      csqFields,
      genomeBuild: 'GRCh38',
      rawHeaderLines: []
    }
    const info = new Map([
      [
        'CSQ',
        [
          'G|intron_variant|MODIFIER|GENE1|ENST0001|protein_coding|||NO||5.1',
          'G|missense_variant|MODERATE|GENE1|ENST0002|protein_coding|c.100A>G|p.Lys34Glu|YES|NM_0001.1|28.4'
        ].join(',')
      ]
    ])
    const [res] = parseAnnotationsForAlleles(info, header, ['G'], 'A')
    expect(res.transcript).toBe('ENST0002')
    expect(res.cadd).toBe(28.4)
    expect(res.transcripts).toHaveLength(2)
    expect(res.transcripts.find((t) => t.transcript_id === 'ENST0002')?.is_selected).toBe(1)
    expect(res.selectedFields?.get('MANE_SELECT')).toBe('NM_0001.1')
  })
})
