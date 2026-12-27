import { describe, it, expect } from 'vitest'
import { detectCaller } from '../../../../src/main/import/vcf/caller-detector'

describe('detectCaller', () => {
  it('detects Sniffles2 with version', () => {
    const result = detectCaller(['##source=Sniffles2_2.6.3'])
    expect(result.name).toBe('Sniffles2')
    expect(result.version).toBe('2.6.3')
    expect(result.defaultVariantType).toBe('sv')
  })

  it('detects Spectre', () => {
    const result = detectCaller(['##source=Spectre'])
    expect(result.name).toBe('Spectre')
    expect(result.defaultVariantType).toBe('cnv')
    expect(result.defaultFilters.passOnly).toBe(false)
  })

  it.each([
    ['##source=straglr_1.4.5', 'Straglr', '1.4.5', 'str'],
    ['##source=Straglr-1.5.0', 'Straglr', '1.5.0', 'str'],
    // The spelling of the synthetic fixture and of files imported so far.
    ['##source=strglr_1.4.5', 'Straglr', '1.4.5', 'str'],
    ['##source=CNVkit v0.9.10', 'CNVkit', '0.9.10', 'cnv'],
    ['##source=ExomeDepth', 'ExomeDepth', null, 'cnv'],
    ['##source=PostprocessGermlineCNVCalls', 'GATK_gCNV', null, 'cnv'],
    ['##source=GenerateSVCandidates 1.6.0', 'Manta', '1.6.0', 'sv'],
    ['##source=GATK gCNV', 'GATK_gCNV', null, 'cnv'],
    // The program names itself; a path that contains another tool's name does not count.
    ['##source=DeepVariant /proj/cnvkit_panel/a.bed', 'DeepVariant', null, 'snv'],
    ['##command=/opt/dv/run_deepvariant --regions /x/cnvkit.bed', 'DeepVariant', null, 'snv'],
    ['##command=/proj/cnvkit_panel/sniffles2 --input a.bam', 'Sniffles2', null, 'sv'],
    ['##command=python3 /opt/cnvkit/cnvkit.py export vcf a.cns', 'CNVkit', null, 'cnv'],
    ['##command=java -Xmx4g -jar /opt/ExpansionHunter.jar', 'ExpansionHunter', null, 'str'],
    [
      '##command=singularity exec /x/dv.sif /opt/bin/run_deepvariant --ref /x/cnvkit.fa',
      'DeepVariant',
      null,
      'snv'
    ],
    ['##command=bcftools view /proj/cnvkit_panel/calls.vcf', 'unknown', null, 'snv']
  ])('detects %s', (line, name, version, defaultVariantType) => {
    expect(detectCaller([line])).toMatchObject({ name, version, defaultVariantType })
  })

  it('detects Clair3 with quality default', () => {
    const result = detectCaller(['##source=Clair3'])
    expect(result.name).toBe('Clair3')
    expect(result.defaultFilters.passOnly).toBe(true)
    expect(result.defaultFilters.minQual).toBe(2)
  })

  it('detects DRAGEN', () => {
    const result = detectCaller(['##source=DRAGEN_CNV'])
    expect(result.name).toBe('DRAGEN')
  })

  it('returns unknown for unrecognized caller', () => {
    const result = detectCaller(['##source=UnknownTool'])
    expect(result.name).toBe('unknown')
    expect(result.defaultFilters.passOnly).toBe(false)
  })

  it('handles missing ##source line', () => {
    const result = detectCaller(['##fileformat=VCFv4.2', '##contig=<ID=chr1>'])
    expect(result.name).toBe('unknown')
  })

  it('detects caller from ##command line as fallback', () => {
    const result = detectCaller([
      '##fileformat=VCFv4.2',
      '##command="/opt/bin/sniffles --input sample.bam"'
    ])
    expect(result.name).toBe('Sniffles2')
  })
})
