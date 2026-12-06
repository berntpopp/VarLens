import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { ApiCache } from '../../../../src/main/services/api/ApiCache'
import { VepApiClient, vepCacheKey } from '../../../../src/main/services/api/VepApiClient'
import { GnomadApiClient } from '../../../../src/main/services/api/GnomadApiClient'
import {
  SpliceAIApiClient,
  resolveSpliceAiAssembly
} from '../../../../src/main/services/api/SpliceAIApiClient'
import {
  MyVariantApiClient,
  buildMyVariantHgvs,
  resolveMyVariantAssembly
} from '../../../../src/main/services/api/MyVariantApiClient'
import { AlphaFoldPredictionSchema } from '../../../../src/main/services/api/schemas/protein-response'
import { setApiFetch } from '../../../../src/main/services/api/http-fetch'
import { initializeSchema } from '../../../../src/main/database/schema'
import { runMigrations } from '../../../../src/main/database/migrations'

describe('Clinical API audit regressions (F-01, F-06, F-08, F-09, F-38)', () => {
  let db: Database.Database
  let cache: ApiCache

  beforeEach(() => {
    db = new Database(':memory:')
    initializeSchema(db)
    runMigrations(db)
    cache = new ApiCache(() => db)
  })

  afterEach(() => {
    setApiFetch(null)
    db.close()
  })

  it('routes VEP GRCh37 requests to grch37.rest.ensembl.org with build-scoped cache key (F-01)', async () => {
    const urls: string[] = []
    setApiFetch(async (url) => {
      urls.push(url)
      return new Response(
        JSON.stringify([
          {
            id: 'test',
            input: '1 100 . A G',
            most_severe_consequence: 'missense_variant',
            transcript_consequences: []
          }
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const client = new VepApiClient(cache)
    const r37 = await client.fetchVariantAnnotation('1', 100, 'A', 'G', 'GRCh37')
    const r38 = await client.fetchVariantAnnotation('1', 100, 'A', 'G', 'GRCh38')

    expect(r37.success).toBe(true)
    expect(r38.success).toBe(true)
    expect(urls[0]).toMatch(/^https:\/\/grch37\.rest\.ensembl\.org\/vep\/human\/region\//)
    expect(urls[1]).toMatch(/^https:\/\/rest\.ensembl\.org\/vep\/human\/region\//)
    expect(vepCacheKey('1', 100, 'A', 'G', 'GRCh37')).not.toBe(
      vepCacheKey('1', 100, 'A', 'G', 'GRCh38')
    )
    expect(resolveMyVariantAssembly('GRCh37')).toBe('hg19')
    expect(resolveMyVariantAssembly('hg19')).toBe('hg19')
    expect(resolveMyVariantAssembly('GRCh38')).toBe('hg38')
    expect(resolveSpliceAiAssembly('GRCh37')).toBe('37')
    expect(resolveSpliceAiAssembly('GRCh38')).toBe('38')
  })

  it('derives GRCh37 for gnomad_r2_1 and sums exome+genome AN so AF stays <= 1 (F-01, F-06)', async () => {
    const bodies: Array<Record<string, unknown>> = []
    setApiFetch(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(
        JSON.stringify({
          data: {
            gene: {
              gene_id: 'ENSG00000141510',
              symbol: 'TP53',
              variants: [
                {
                  variant_id: '17-7577120-C-T',
                  pos: 7577120,
                  exome: { ac: 80, an: 100, af: 0.8 },
                  genome: { ac: 60, an: 100, af: 0.6 },
                  transcript_consequence: {
                    major_consequence: 'missense_variant',
                    hgvsp: 'p.Arg273His'
                  }
                }
              ]
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const client = new GnomadApiClient(cache)
    const geneRes = await client.fetchGeneVariants('TP53', 'gnomad_r2_1')
    expect(geneRes.success).toBe(true)
    if (geneRes.success) {
      expect(geneRes.variants[0].alleleCount).toBe(140)
      expect(geneRes.variants[0].alleleNumber).toBe(200)
      expect(geneRes.variants[0].alleleFrequency).toBeCloseTo(0.7)
    }
    expect((bodies[0].variables as Record<string, unknown>).referenceGenome).toBe('GRCh37')

    cache.set(
      'clinvar:TP53:GRCh38',
      JSON.stringify({
        data: {
          gene: {
            clinvar_variants: [
              {
                variant_id: '17-7673802-C-T',
                pos: 7673802,
                gnomad: { exome: { ac: 100, an: 100 }, genome: { ac: 100, an: 100 } }
              }
            ]
          }
        }
      }),
      30
    )
    const cvRes = await client.fetchClinVarVariants('TP53', 'gnomad_r4')
    expect(cvRes.success).toBe(true)
    if (cvRes.success) {
      expect(cvRes.variants[0].alleleFrequency).toBe(1)
    }
  })

  it('guards NaN in SpliceAI missing deltas and rejects query-param injection (F-08, F-38a)', async () => {
    const fetchSpy = vi.fn()
    setApiFetch(fetchSpy)
    const client = new SpliceAIApiClient(cache)

    const injected = await client.fetchSpliceAIScores('17', 100, 'G', 'A&distance=9999&mask=1')
    expect(injected.success).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()

    cache.set(
      'spliceai:38:17-43092919-G-A',
      JSON.stringify({
        variant: '17-43092919-G-A',
        chrom: '17',
        pos: 43092919,
        ref: 'G',
        alt: 'A',
        scores: [{ DS_AG: '0.85', DS_AL: '.', DS_DG: '0.00', DS_DL: '' }]
      }),
      30
    )
    const res = await client.fetchSpliceAIScores('chr17', 43092919, 'G', 'A', '38')
    expect(res.success).toBe(true)
    if (res.success) {
      expect(res.scores.max_delta).toBe(0.85)
      expect(res.scores.ds_al).toBe(0)
      expect(res.scores.ds_dl).toBe(0)
    }
  })

  it('builds indel/delins/chrM HGVS and computes min SIFT / null on empty arrays in MyVariant (F-09)', () => {
    expect(buildMyVariantHgvs('chr17', 43092919, 'G', 'A')).toBe('chr17:g.43092919G>A')
    expect(buildMyVariantHgvs('chr17', 43092919, 'AT', 'A')).toBe('chr17:g.43092920del')
    expect(buildMyVariantHgvs('chr17', 43092919, 'ATG', 'A')).toBe('chr17:g.43092920_43092921del')
    expect(buildMyVariantHgvs('chr17', 43092919, 'A', 'ATT')).toBe('chr17:g.43092919_43092920insTT')
    expect(buildMyVariantHgvs('chr17', 43092919, 'ATG', 'ACC')).toBe(
      'chr17:g.43092920_43092921delinsCC'
    )
    expect(buildMyVariantHgvs('chrM', 100, 'A', 'G')).toBe('chrM:g.100A>G')
    expect(buildMyVariantHgvs('MT', 100, 'A', 'G')).toBe('chrM:g.100A>G')

    const client = new MyVariantApiClient(cache)
    const extracted = client.extractScores({
      dbnsfp: {
        sift: { score: [0.5, 0.001], pred: ['T', 'D'] },
        polyphen2: { hdiv: { score: [], pred: [] } },
        alphamissense: { score: [], pred: [] }
      }
    })
    expect(extracted.sift_score).toBe(0.001)
    expect(extracted.polyphen_score).toBeNull()
    expect(extracted.polyphen_pred).toBeNull()
    expect(extracted.alphamissense_score).toBeNull()
    expect(extracted.alphamissense_pred).toBeNull()
  })

  it('rejects non-HTTPS or off-origin AlphaFold URLs (F-38c)', () => {
    expect(
      AlphaFoldPredictionSchema.safeParse({
        entryId: 'AF-P04637',
        cifUrl: 'https://alphafold.ebi.ac.uk/files/AF-P04637-F1-model_v4.cif'
      }).success
    ).toBe(true)
    expect(
      AlphaFoldPredictionSchema.safeParse({
        entryId: 'AF-P04637',
        cifUrl: 'http://169.254.169.254/latest/meta-data/'
      }).success
    ).toBe(false)
    expect(
      AlphaFoldPredictionSchema.safeParse({
        entryId: 'AF-P04637',
        pdbUrl: 'javascript:alert(1)'
      }).success
    ).toBe(false)
  })
})
