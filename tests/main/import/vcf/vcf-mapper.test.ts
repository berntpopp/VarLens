import { describe, it, expect } from 'vitest'
import { mapVcfRecord } from '../../../../src/main/import/vcf/VcfMapper'
import { parseVcfHeaderFromLines } from '../../../../src/main/import/vcf/vcf-header-parser'
import type { VcfRawRecord, VcfHeader } from '../../../../src/main/import/vcf/types'
import { DEFAULT_INFO_FIELD_MAPPINGS } from '../../../../src/main/import/vcf/info-field-registry'
import { VcfResourceLimitError } from '../../../../src/main/import/vcf/vcf-resource-limits'

function makeHeader(): VcfHeader {
  return {
    fileformat: 'VCFv4.2',
    samples: ['HG005', 'HG006', 'HG007'],
    infoDefs: new Map([
      [
        'CSQ',
        {
          id: 'CSQ',
          number: '.',
          type: 'String' as const,
          description:
            'VEP Format: Allele|Consequence|IMPACT|SYMBOL|Gene|Feature_type|Feature|BIOTYPE|EXON|INTRON|HGVSc|HGVSp|cDNA_position|CDS_position|Protein_position|Amino_acids|Codons|CANONICAL|MANE_SELECT|gnomADe_AF|CADD_PHRED|ClinVar_CLNSIG|SIFT|PolyPhen'
        }
      ],
      [
        'CLINVAR_CLNSIG',
        { id: 'CLINVAR_CLNSIG', number: '.', type: 'String' as const, description: 'ClinVar' }
      ]
    ]),
    formatDefs: new Map([
      ['GT', { id: 'GT', number: '1', type: 'String' as const, description: 'Genotype' }],
      ['GQ', { id: 'GQ', number: '1', type: 'Integer' as const, description: 'Genotype Quality' }],
      ['DP', { id: 'DP', number: '1', type: 'Integer' as const, description: 'Read Depth' }],
      ['AD', { id: 'AD', number: 'R', type: 'Integer' as const, description: 'Allelic depths' }]
    ]),
    contigs: new Map(),
    annotationType: 'csq',
    csqFields: [
      'Allele',
      'Consequence',
      'IMPACT',
      'SYMBOL',
      'Gene',
      'Feature_type',
      'Feature',
      'BIOTYPE',
      'EXON',
      'INTRON',
      'HGVSc',
      'HGVSp',
      'cDNA_position',
      'CDS_position',
      'Protein_position',
      'Amino_acids',
      'Codons',
      'CANONICAL',
      'MANE_SELECT',
      'gnomADe_AF',
      'CADD_PHRED',
      'ClinVar_CLNSIG',
      'SIFT',
      'PolyPhen'
    ],
    genomeBuild: 'GRCh38',
    rawHeaderLines: []
  }
}

describe('VcfMapper', () => {
  const header = makeHeader()

  it('maps a single-allelic CSQ-annotated variant', () => {
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 20000100,
      id: 'rs123456',
      ref: 'A',
      alt: ['G'],
      qual: 99,
      filter: 'PASS',
      info: new Map([
        [
          'CSQ',
          'G|missense_variant|MODERATE|COMT|ENSG00000093010|Transcript|ENST00000361682|protein_coding|3/6|.|c.322A>G|p.Met108Val|472|322|108|M/V|Atg/Gtg|YES|NM_000754.4||25.3|Uncertain_significance|deleterious(0.01)|probably_damaging(0.95)'
        ]
      ]),
      format: ['GT', 'GQ', 'DP', 'AD'],
      samples: new Map([
        ['HG005', ['0/1', '99', '45', '22,23']],
        ['HG006', ['0/0', '99', '40', '40,0']],
        ['HG007', ['0/0', '99', '38', '38,0']]
      ])
    }

    const results = mapVcfRecord(record, header, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(1)
    const v = results[0]

    expect(v.chr).toBe('chr22')
    expect(v.pos).toBe(20000100)
    expect(v.ref).toBe('A')
    expect(v.alt).toBe('G')
    expect(v.gene_symbol).toBe('COMT')
    expect(v.consequence).toBe('MODERATE')
    expect(v.func).toBe('missense_variant')
    expect(v.transcript).toBe('ENST00000361682')
    expect(v.cdna).toBe('c.322A>G')
    expect(v.aa_change).toBe('p.Met108Val')
    expect(v.cadd).toBeCloseTo(25.3, 1)
    expect(v.clinvar).toBe('Uncertain_significance')
    expect(v.gt_num).toBe('0/1')
    expect(v.gq).toBe(99)
    expect(v.dp).toBe(45)
    expect(v.ad_ref).toBe(22)
    expect(v.ad_alt).toBe(23)
    expect(v.ab).toBeCloseTo(23 / 45, 4)
    expect(v.qual).toBe(99)
    expect(v.filter).toBe('PASS')
    expect(v.source_format).toBe('vcf')
    expect(v._transcripts).toBeDefined()
    expect(v._transcripts!.length).toBeGreaterThanOrEqual(1)
  })

  it('skips ref-homozygous variants for the selected sample', () => {
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 100,
      id: null,
      ref: 'A',
      alt: ['G'],
      qual: 99,
      filter: 'PASS',
      info: new Map(),
      format: ['GT', 'GQ', 'DP', 'AD'],
      samples: new Map([['HG005', ['0/0', '99', '40', '40,0']]])
    }

    const results = mapVcfRecord(record, header, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(0)
  })

  it('skips no-call variants (./.)', () => {
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 100,
      id: null,
      ref: 'A',
      alt: ['G'],
      qual: 99,
      filter: 'PASS',
      info: new Map(),
      format: ['GT', 'GQ', 'DP', 'AD'],
      samples: new Map([['HG005', ['./.', '.', '.', '.']]])
    }

    const results = mapVcfRecord(record, header, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(0)
  })

  it('splits multi-allelic into two mapped variants', () => {
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 20002000,
      id: 'rs456789',
      ref: 'A',
      alt: ['G', 'T'],
      qual: 95,
      filter: 'PASS',
      info: new Map([
        [
          'CSQ',
          'G|missense_variant|MODERATE|COMT|E1|Transcript|T1|protein_coding|||c.1A>G|p.I114V|||||YES|NM_000754.4|0.08|18.5||tolerated(0.3)|benign(0.1),T|missense_variant|MODERATE|COMT|E1|Transcript|T1|protein_coding|||c.1A>T|p.I114F|||||YES|NM_000754.4|0.02|23.7||deleterious(0.02)|possibly_damaging(0.8)'
        ]
      ]),
      format: ['GT', 'GQ', 'DP', 'AD'],
      samples: new Map([
        ['HG005', ['0/1', '95', '50', '25,25,0']],
        ['HG006', ['0/2', '90', '48', '24,0,24']]
      ])
    }

    // HG005 has 0/1: only ALT=G is relevant
    const resultsHG005 = mapVcfRecord(record, header, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)
    expect(resultsHG005).toHaveLength(1)
    expect(resultsHG005[0].alt).toBe('G')

    // HG006 has 0/2: only ALT=T is relevant
    const resultsHG006 = mapVcfRecord(record, header, 'HG006', DEFAULT_INFO_FIELD_MAPPINGS)
    expect(resultsHG006).toHaveLength(1)
    expect(resultsHG006[0].alt).toBe('T')
  })

  it('assigns each split ALT its own AD depth when the AD header lacks Number=R', () => {
    const headerNoAdDef: VcfHeader = {
      ...header,
      formatDefs: new Map([
        ['GT', { id: 'GT', number: '1', type: 'String' as const, description: 'Genotype' }],
        [
          'GQ',
          { id: 'GQ', number: '1', type: 'Integer' as const, description: 'Genotype Quality' }
        ],
        ['DP', { id: 'DP', number: '1', type: 'Integer' as const, description: 'Read Depth' }]
        // No AD def — the VCF omits ##FORMAT=<ID=AD,Number=R,...>
      ])
    }

    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 20005000,
      id: null,
      ref: 'A',
      alt: ['G', 'T'],
      qual: 90,
      filter: 'PASS',
      info: new Map(),
      format: ['GT', 'GQ', 'DP', 'AD'],
      samples: new Map([['HG005', ['0/2', '90', '48', '10,3,7']]])
    }

    // HG005 carries genotype 0/2 -> only the second ALT (T, altIdx=1) is relevant
    const results = mapVcfRecord(record, headerNoAdDef, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(1)
    expect(results[0].alt).toBe('T')
    expect(results[0].ad_ref).toBe(10)
    // Must be ALT#2's own depth (7), not ALT#1's depth (3); AB uses total site AD (10+3+7=20).
    expect(results[0].ad_alt).toBe(7)
    expect(results[0].ab).toBeCloseTo(7 / 20, 4)
  })

  it('does not derive allele depths from an explicitly non-allelic AD vector', () => {
    const fixedAdHeader: VcfHeader = {
      ...header,
      formatDefs: new Map(header.formatDefs).set('AD', {
        id: 'AD',
        number: '2',
        type: 'Integer',
        description: 'Caller-specific fixed pair, not REF plus ALTs'
      })
    }
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 20005500,
      id: null,
      ref: 'A',
      alt: ['G', 'T'],
      qual: 90,
      filter: 'PASS',
      info: new Map(),
      format: ['GT', 'AD'],
      samples: new Map([['HG005', ['0/2', '10,7']]])
    }

    const results = mapVcfRecord(record, fixedAdHeader, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ alt: 'T', ad_ref: null, ad_alt: null, ab: null })
  })

  it('maps ALLELE_NUM annotations and AD through the parsed-header multi-allelic path', () => {
    const parsedHeader = parseVcfHeaderFromLines([
      '##fileformat=VCFv4.2',
      '##INFO=<ID=CSQ,Number=.,Type=String,Description="VEP Format: Allele|Consequence|IMPACT|SYMBOL|Feature|ALLELE_NUM">',
      '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
      '##FORMAT=<ID=AD,Number=R,Type=Integer,Description="Allelic depths">',
      '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tHG005'
    ])
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 20006000,
      id: null,
      ref: 'CAT',
      alt: ['C', 'CA'],
      qual: 90,
      filter: 'PASS',
      info: new Map([
        ['CSQ', '-|frameshift_variant|HIGH|GENE1|T1|1,-|inframe_deletion|MODERATE|GENE2|T2|2']
      ]),
      format: ['GT', 'AD'],
      samples: new Map([['HG005', ['1/2', '5,7,11']]])
    }

    const results = mapVcfRecord(record, parsedHeader, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({
      alt: 'C',
      gene_symbol: 'GENE1',
      func: 'frameshift_variant',
      gt_num: '1/.',
      ad_ref: 5,
      ad_alt: 7
    })
    // CAT>CA trimmed to its minimal anchored form after CSQ matching (#587).
    expect(results[1]).toMatchObject({
      pos: 20006001,
      ref: 'AT',
      alt: 'A',
      gene_symbol: 'GENE2',
      func: 'inframe_deletion',
      gt_num: './1',
      ad_ref: 5,
      ad_alt: 11
    })
  })

  it('maps ANN-annotated variant with standalone INFO fields', () => {
    const annHeader: VcfHeader = {
      ...header,
      annotationType: 'ann',
      csqFields: null
    }

    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 20004000,
      id: 'rs567890',
      ref: 'T',
      alt: ['C'],
      qual: 88,
      filter: 'PASS',
      info: new Map([
        [
          'ANN',
          'C|missense_variant|MODERATE|SNAP29|ENSG00000099940|transcript|ENST00000215730.5|protein_coding|4/7|c.310T>C|p.Ser104Pro|310/1089|310/828|104/275||'
        ],
        ['CLINVAR_CLNSIG', 'Likely_pathogenic'],
        ['dbNSFP_CADD_phred', '26.5'],
        ['dbNSFP_REVEL_score', '0.82']
      ]),
      format: ['GT', 'GQ', 'DP', 'AD'],
      samples: new Map([['HG005', ['0/1', '88', '44', '22,22']]])
    }

    const results = mapVcfRecord(record, annHeader, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(1)
    const v = results[0]
    expect(v.gene_symbol).toBe('SNAP29')
    expect(v.clinvar).toBe('Likely_pathogenic')
    expect(v.cadd).toBeCloseTo(26.5, 1)
    expect(v.info_json).not.toBeNull()
    const infoJson = JSON.parse(v.info_json!)
    expect(infoJson['dbNSFP_REVEL_score']).toBe('0.82')
  })

  it('handles unannotated VCF with only core fields', () => {
    const unannotatedHeader: VcfHeader = {
      ...header,
      annotationType: 'none',
      csqFields: null
    }

    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 100,
      id: null,
      ref: 'A',
      alt: ['G'],
      qual: 50,
      filter: 'PASS',
      info: new Map([['AF', '0.1']]),
      format: ['GT', 'GQ', 'DP', 'AD'],
      samples: new Map([['HG005', ['0/1', '50', '20', '10,10']]])
    }

    const results = mapVcfRecord(record, unannotatedHeader, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)

    expect(results).toHaveLength(1)
    const v = results[0]
    expect(v.chr).toBe('chr22')
    expect(v.gt_num).toBe('0/1')
    expect(v.gene_symbol).toBeNull()
    // Plain AF is the caller's sample allele frequency, not a gnomAD population
    // frequency — it must not be mapped to gnomad_af, but it must still be
    // preserved in info_json rather than silently dropped.
    expect(v.gnomad_af).toBeNull()
    expect(v.info_json).not.toBeNull()
    expect(JSON.parse(v.info_json!)['AF']).toBe('0.1')
  })

  it.each([
    // [ref, alt, info] → stored [pos, ref, alt, variant_type] (#587)
    ['ACG', 'ATG', [], [101, 'C', 'T', 'snv']], // padded SNV trims to an SNV
    ['CAGCAACAG', 'CAGCAGCAG', [['SVTYPE', 'STR']], [100, 'CAGCAACAG', 'CAGCAGCAG', 'str']],
    ['ACGTACGT', 'AT', [['SVTYPE', 'DEL']], [100, 'ACGTACGT', 'AT', 'sv']]
  ] as const)('trims %s>%s only when it is a small variant', (ref, alt, info, expected) => {
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 100,
      id: null,
      ref,
      alt: [alt],
      qual: 50,
      filter: 'PASS',
      info: new Map(info.map(([k, v]) => [k, v])),
      format: ['GT'],
      samples: new Map([['HG005', ['0/1']]])
    }
    const noCsq: VcfHeader = { ...header, annotationType: 'none', csqFields: null }
    const [v] = mapVcfRecord(record, noCsq, 'HG005', DEFAULT_INFO_FIELD_MAPPINGS)
    expect([v.pos, v.ref, v.alt, v.variant_type]).toEqual(expected)
  })

  it('rejects structural ALT fanout before expanded INFO output can exhaust memory', () => {
    const alt = Array.from({ length: 1_000 }, (_, index) => `<DEL:${index}>`)
    const record: VcfRawRecord = {
      chrom: 'chr22',
      pos: 100,
      id: null,
      ref: 'A',
      alt,
      qual: 50,
      filter: 'PASS',
      info: new Map([
        ['SVTYPE', 'DEL'],
        ['ADVERSARIAL_PAYLOAD', 'x'.repeat(100_000)]
      ]),
      format: ['GT'],
      samples: new Map([['HG005', ['./.']]])
    }

    expect(() => mapVcfRecord(record, { ...header, annotationType: 'none' }, 'HG005', [])).toThrow(
      VcfResourceLimitError
    )
  })

  it('skips a sample with GT=0/0 or 0|0 on an SV record', () => {
    const svRecordSymbolic: VcfRawRecord = {
      chrom: 'chr1',
      pos: 1000,
      id: null,
      ref: 'N',
      alt: ['<DEL>'],
      qual: 60,
      filter: 'PASS',
      info: new Map([['SVTYPE', 'DEL']]),
      format: ['GT'],
      samples: new Map([['HG005', ['0/0']]])
    }
    const resultsSymbolic = mapVcfRecord(svRecordSymbolic, header, 'HG005', [])
    expect(resultsSymbolic).toHaveLength(0)

    const svRecordSequenceAlt: VcfRawRecord = {
      chrom: 'chr1',
      pos: 2000,
      id: null,
      ref: 'A',
      alt: ['ACCCCCAGGAGTTCGAGACCAGCCTGGCCAACATGGTGAA'],
      qual: 60,
      filter: 'PASS',
      info: new Map([
        ['SVTYPE', 'INS'],
        ['SVLEN', '39']
      ]),
      format: ['GT'],
      samples: new Map([['HG005', ['0|0']]])
    }
    const resultsSequence = mapVcfRecord(svRecordSequenceAlt, header, 'HG005', [])
    expect(resultsSequence).toHaveLength(0)
  })

  it('maps an SV record when sample genotype is missing or no-call (GT=./. or GT=.) with CN/support', () => {
    // Case 1: GT=./. with CN
    const cnvRecord: VcfRawRecord = {
      chrom: 'chr1',
      pos: 5000000,
      id: null,
      ref: 'N',
      alt: ['<DEL>'],
      qual: 30,
      filter: 'PASS',
      info: new Map([
        ['SVTYPE', 'DEL'],
        ['END', '5500000'],
        ['CN', '1']
      ]),
      format: ['GT', 'CN'],
      samples: new Map([['HG005', ['./.', '1']]])
    }
    const cnvResults = mapVcfRecord(cnvRecord, header, 'HG005', [], 'Spectre')
    expect(cnvResults).toHaveLength(1)
    expect(cnvResults[0].variant_type).toBe('cnv')
    expect(cnvResults[0].gt_num).toBe('./.')
    expect(cnvResults[0]._cnv?.copy_number).toBe(1)

    // Case 2: GT=. with SUPPORT
    const svRecord: VcfRawRecord = {
      chrom: 'chr1',
      pos: 1000000,
      id: null,
      ref: 'N',
      alt: ['<DEL>'],
      qual: 60,
      filter: 'PASS',
      info: new Map([
        ['SVTYPE', 'DEL'],
        ['END', '1005000'],
        ['SVLEN', '-5000'],
        ['SUPPORT', '15']
      ]),
      format: ['GT', 'SUPPORT'],
      samples: new Map([['HG005', ['.', '15']]])
    }
    const svResults = mapVcfRecord(svRecord, header, 'HG005', [])
    expect(svResults).toHaveLength(1)
    expect(svResults[0].variant_type).toBe('sv')
    expect(svResults[0].gt_num).toBe('.')
    expect(svResults[0]._sv?.support).toBe(15)
  })

  it('skips symbolic non-variant alleles (<NON_REF> and <*>) even if sample GT is non-ref', () => {
    // <NON_REF> with GT=0/1 and GT=0/0
    const nonRefRecord: VcfRawRecord = {
      chrom: 'chr22',
      pos: 1000,
      id: null,
      ref: 'A',
      alt: ['<NON_REF>'],
      qual: 30,
      filter: 'PASS',
      info: new Map(),
      format: ['GT', 'DP'],
      samples: new Map([
        ['HG005', ['0/1', '30']],
        ['HG006', ['0/0', '30']]
      ])
    }
    expect(mapVcfRecord(nonRefRecord, header, 'HG005', [])).toHaveLength(0)
    expect(mapVcfRecord(nonRefRecord, header, 'HG006', [])).toHaveLength(0)

    // <*> with GT=0/1 and GT=0/0
    const starRecord: VcfRawRecord = {
      chrom: 'chr22',
      pos: 2000,
      id: null,
      ref: 'G',
      alt: ['<*>'],
      qual: 40,
      filter: 'PASS',
      info: new Map(),
      format: ['GT', 'DP'],
      samples: new Map([
        ['HG005', ['0/1', '25']],
        ['HG006', ['0/0', '25']]
      ])
    }
    expect(mapVcfRecord(starRecord, header, 'HG005', [])).toHaveLength(0)
    expect(mapVcfRecord(starRecord, header, 'HG006', [])).toHaveLength(0)

    // Multi-allelic site with variant + <NON_REF>
    const mixedRecord: VcfRawRecord = {
      chrom: 'chr22',
      pos: 3000,
      id: null,
      ref: 'C',
      alt: ['T', '<NON_REF>'],
      qual: 50,
      filter: 'PASS',
      info: new Map(),
      format: ['GT', 'DP'],
      samples: new Map([
        ['HG005', ['0/1', '20']],
        ['HG006', ['0/2', '20']]
      ])
    }
    const hg005Results = mapVcfRecord(mixedRecord, header, 'HG005', [])
    expect(hg005Results).toHaveLength(1)
    expect(hg005Results[0].alt).toBe('T')

    const hg006Results = mapVcfRecord(mixedRecord, header, 'HG006', [])
    expect(hg006Results).toHaveLength(0)
  })

  it('skips allele 1 and maps allele 2 for a multi-allelic SV where sample is GT=0/2', () => {
    const multiSvHeader: VcfHeader = {
      ...header,
      formatDefs: new Map([
        ['GT', { id: 'GT', number: '1', type: 'String' as const, description: 'Genotype' }],
        ['CN', { id: 'CN', number: '1', type: 'Integer' as const, description: 'Copy number' }]
      ])
    }
    const multiSvRecord: VcfRawRecord = {
      chrom: 'chr1',
      pos: 5000000,
      id: null,
      ref: 'N',
      alt: ['<DEL>', '<DUP>'],
      qual: 50,
      filter: 'PASS',
      info: new Map([['SVTYPE', 'DEL']]),
      format: ['GT', 'CN'],
      samples: new Map([['HG005', ['0/2', '3']]])
    }

    const results = mapVcfRecord(multiSvRecord, multiSvHeader, 'HG005', [])
    expect(results).toHaveLength(1)
    expect(results[0].alt).toBe('<DUP>')
    expect(results[0].gt_num).toBe('0/1')
  })
})
