import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  GeneContextBuilder,
  alleleKey
} from '../../src/main/services/scoring/evidence/case-context'
import {
  DEFAULT_INFO_FIELD_MAPPINGS,
  applyInfoFieldRegistry
} from '../../src/main/import/vcf/info-field-registry'
import { firthLogisticRegression } from '../../src/main/statistics/logistic'
import { logisticBurdenTest } from '../../src/main/statistics/burden'
import { scoreSv } from '../../src/main/services/scoring/score-sv'
import { compileRule } from '../../src/shared/dsl/evaluate'
import { calculateClassification } from '../../src/shared/acmg/acmg-calculator'
import { BedFilter } from '../../src/main/import/vcf/bed-filter'
import { passesPreMappingFilters } from '../../src/main/import/vcf/import-filters'
import { mapClinvarBoost } from '../../src/main/services/scoring/index'
import { ObjectFormatMapper } from '../../src/main/import/transforms/ObjectFormatMapper'
import type { AnnotationResult } from '../../src/main/import/vcf/types'
import type { ShortlistCandidate } from '../../src/shared/types/shortlist'

describe('Domain 5 clinical genetics & import regression suite', () => {
  it('Finding 41: deduplicates split 1/2 multi-allelic STR rows at the same locus', () => {
    const row1 = {
      id: 1,
      chr: 'chr9',
      pos: 71652203,
      ref: 'A',
      alt: '<STR10>',
      gene_symbol: 'FXN',
      gt_num: '1/.',
      variant_type: 'str',
      end_pos: 71652263,
      str_repeat_id: 'FXN',
      str_alt_copies: '10/80',
      str_status: 'full_mutation'
    }
    const row2 = {
      ...row1,
      id: 2,
      alt: '<STR80>',
      gt_num: './1'
    }
    expect(alleleKey(row1)).toBe(alleleKey(row2))

    const builder = new GeneContextBuilder({ build: 'GRCh38', sex: null })
    builder.add([row1, row2])
    const ctx = builder.build()
    expect(ctx.hetHits('FXN')).toBe(1)
    expect(ctx.derived(row1).partners).toEqual([])
    expect(ctx.derived(row2).partners).toEqual([])
  })

  it('Finding 42: preserves valid INFO values over later missing aliases and respects infoIds priority', () => {
    const emptyAnn: AnnotationResult = {
      geneSymbol: null,
      consequence: null,
      impact: null,
      transcript: null,
      cdna: null,
      aaChange: null,
      gnomadAf: null,
      cadd: null,
      clinvar: null,
      transcripts: []
    }
    const missingLater = applyInfoFieldRegistry(
      new Map([
        ['gnomADe_AF', '0.001'],
        ['gnomADg_AF', '.']
      ]),
      DEFAULT_INFO_FIELD_MAPPINGS,
      emptyAnn
    )
    expect(missingLater.mappedValues.get('gnomad_af')).toBeCloseTo(0.001, 6)

    const reverseOrder = applyInfoFieldRegistry(
      new Map([
        ['gnomAD_AF', '0.05'],
        ['gnomADg_AF', '0.02'],
        ['gnomADe_AF', '0.001']
      ]),
      DEFAULT_INFO_FIELD_MAPPINGS,
      emptyAnn
    )
    expect(reverseOrder.mappedValues.get('gnomad_af')).toBeCloseTo(0.001, 6)
  })

  it('Finding 43: Firth regression converges on skewed separated cohorts and burden test rejects single-group cohorts', () => {
    // Skewed Mendelian cohort: 2 cases with burden=1, 98 controls with burden=0
    const burden = [...Array(2).fill(1), ...Array(98).fill(0)]
    const y = [...Array(2).fill(1), ...Array(98).fill(0)]
    const firth = firthLogisticRegression(burden, y)
    expect(firth.converged).toBe(true)
    expect(firth.beta).toBeGreaterThan(0)
    expect(firth.p_value).toBeLessThan(0.05)

    const singleGroup = logisticBurdenTest(
      [
        {
          group: 1,
          dosages: [1],
          variant_mafs: [0.001],
          variant_cadds: [25],
          covariate_values: []
        },
        { group: 1, dosages: [0], variant_mafs: [0.001], variant_cadds: [25], covariate_values: [] }
      ],
      'uniform'
    )
    expect(singleGroup.p_value).toBeNull()
    expect(singleGroup.warning).toBe('SINGLE_GROUP')
  })

  it('Finding 44: signed negative SVLEN deletions score as large SVs and match DSL sv_length rules', () => {
    const deletion = {
      id: 1,
      variant_type: 'sv',
      sv_length: -50000,
      sv_vaf: 0.5,
      sv_is_precise: 1,
      clinvar: null,
      hpo_sim_score: null
    } as unknown as ShortlistCandidate
    expect(scoreSv(deletion).impact).toBe(1.0)

    const compiled = compileRule('sv_length:>=:1000')
    expect(compiled.ok).toBe(true)
    if (compiled.ok) {
      expect(compiled.predicate({ sv_length: -5000 })).toBe(true)
      expect(compiled.predicate({ sv_length: -500 })).toBe(false)
    }
  })

  it('Finding 45: ACMG classifyByRules classifies >=2 Very Strong criteria as Pathogenic', () => {
    const res = calculateClassification(
      [
        { code: 'PVS1', strength: 'very_strong', confirmed: true },
        { code: 'PS2', strength: 'very_strong', confirmed: true }
      ],
      []
    )
    expect(res.netPoints).toBe(16)
    expect(res.classification).toBe('Pathogenic')
  })

  it('Finding 46: VCF BED filter keeps exon-overlapping deletions whose anchor POS is upstream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'varlens-bed-'))
    try {
      const bedPath = join(dir, 'exons.bed')
      writeFileSync(bedPath, 'chr1\t99\t200\n') // 0-based [99, 200) -> 1-based [100, 200]
      const bed = await BedFilter.fromFile(bedPath, 0)
      const record = {
        chrom: 'chr1',
        pos: 98,
        id: '.',
        ref: 'ACGTACGT', // spans 98..105, overlaps [100, 200]
        alt: ['A'],
        qual: 50,
        filter: 'PASS',
        info: new Map<string, string>(),
        format: ['GT'],
        samples: new Map([['S1', ['0/1']]])
      }
      expect(
        passesPreMappingFilters(record, {
          bedFilter: bed,
          bedPadding: 0,
          passOnly: false,
          minQual: null,
          minGq: null,
          minDp: null
        })
      ).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Finding 47: mapClinvarBoost handles spaced and VEP pipe-separated ClinVar values', () => {
    expect(mapClinvarBoost('Pathogenic|Likely_pathogenic')).toBeGreaterThanOrEqual(0.9)
    expect(mapClinvarBoost('Likely pathogenic')).toBeGreaterThanOrEqual(0.9)
    expect(mapClinvarBoost('Pathogenic/Likely pathogenic')).toBeGreaterThanOrEqual(0.9)
    expect(mapClinvarBoost('Conflicting classifications of pathogenicity')).toBe(0)
  })

  it('Finding 50: ObjectFormatMapper skips records with NaN or non-integer pos', async () => {
    const skipped: string[] = []
    const mapper = new ObjectFormatMapper(undefined, (reason) => skipped.push(reason))
    const out: unknown[] = []
    mapper.on('data', (row) => out.push(row))
    mapper.write({ key: 0, value: { chr: '1', pos: ['not-a-number'], ref: 'A', alt: 'G' } })
    mapper.write({ key: 1, value: { chr: '1', pos: '123abc', ref: 'A', alt: 'G' } })
    mapper.write({ key: 2, value: { chr: '1', pos: '1000', ref: 'A', alt: 'G' } })
    mapper.end()
    await new Promise((resolve) => mapper.on('end', resolve))
    expect(skipped).toHaveLength(2)
    expect(out).toHaveLength(1)
  })
})
