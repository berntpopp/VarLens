/**
 * VEP API client with rate limiting, caching, and request cancellation
 *
 * Fetches variant annotations from Ensembl VEP REST API with:
 * - Bottleneck rate limiting (15 req/sec, 55k req/hour)
 * - SQLite caching with 30-day TTL
 * - Request cancellation for rapid variant selection
 * - Zod response validation
 * - Retry on 429 with the shared backoff (retry-backoff.ts), honouring Retry-After
 */

import Bottleneck from 'bottleneck'
import { bareContig } from '../../../shared/utils/contig'
import { canonicalGenomeBuildId } from '../../../shared/config/genome-builds.config'
import type { ResponseCache } from './ApiCache'
import {
  VepResponseSchema,
  type VepResponse,
  type VepTranscriptConsequence
} from './schemas/vep-response'
import type { VepFetchResult } from '../../../shared/types/api-enrichment'
import { selectPreferredVepTranscript } from '../../../shared/utils/vep-transcript'
import { getSpliceAIMaxDelta } from './clinical-thresholds'
import { mainLogger } from '../MainLogger'
import { API_CONFIG } from '../../../shared/config'
import { backoffDelay, retryAfterMs } from './retry-backoff'
import { apiFixturePath, readApiFixture } from './ApiFixtureLoader'
import { apiFetch } from './http-fetch'

/**
 * Normalize chromosome identifier for consistent cache keys
 * Removes 'chr' prefix and standardizes mitochondrial chromosome
 *
 * @example
 * normalizeChromosome('chr1') => '1'
 * normalizeChromosome('chrX') => 'X'
 * normalizeChromosome('chrM') => 'MT'
 * normalizeChromosome('mt') => 'MT'
 */
export function normalizeChromosome(chr: string): string {
  return bareContig(chr)
}

export type VepGenomeBuild = 'GRCh37' | 'GRCh38'

export function resolveVepBuild(genomeBuild?: string): VepGenomeBuild {
  if (genomeBuild !== undefined && canonicalGenomeBuildId(genomeBuild) === 'GRCh37') {
    return 'GRCh37'
  }
  return 'GRCh38'
}

/**
 * Cache key for a VEP lookup. The version changes with the request: `v3` added
 * the genome build, `v4` the MANE, canonical and HGVS fields (a `v3` response
 * lacks them and must not be served).
 */
export function vepCacheKey(
  chr: string,
  pos: number,
  ref: string,
  alt: string,
  genomeBuild?: string
): string {
  const build = resolveVepBuild(genomeBuild)
  return `vep:v4:${build}:${normalizeChromosome(chr)}:${pos}:${ref}:${alt}`
}

/**
 * Ensembl `region/allele` path for a VCF-style (padded) variant, in the
 * Ensembl default format: the exact changed bases, `-` for a deleted
 * sequence, and start = end + 1 for an insertion.
 *
 * @example
 * vepRegionAllele('1', 100, 'ATG', 'A') => '1:101-102:1/-'
 * vepRegionAllele('1', 100, 'A', 'ATT') => '1:101-100:1/TT'
 */
export function vepRegionAllele(chr: string, pos: number, ref: string, alt: string): string {
  const refBases = ref.toUpperCase()
  const altBases = alt.toUpperCase()
  let shared = 0
  while (
    shared < refBases.length &&
    shared < altBases.length &&
    refBases[shared] === altBases[shared]
  ) {
    shared++
  }
  const end = pos + refBases.length - 1
  return `${chr}:${pos + shared}-${end}:1/${altBases.slice(shared) || '-'}`
}

// chr, ref and alt are interpolated into the request URL and the fixture path.
const CHROMOSOME_PATTERN = /^[A-Za-z0-9_.]+$/
const SEQUENCE_ALLELE_PATTERN = /^[ACGTN]+$/i

/**
 * Extracted prediction scores from VEP transcript
 * Used for UI display in side panel
 */
export interface ExtractedScores {
  cadd_phred?: number
  revel_score?: number
  spliceai_max_delta?: number
  sift_prediction?: string
  polyphen_prediction?: string
  gnomad_af?: number
}

export class VepApiClient {
  private cache: ResponseCache | null
  private limiter: Bottleneck
  private abortController: AbortController | undefined
  private readonly baseUrl = 'https://rest.ensembl.org'
  private readonly baseUrlGrch37 = 'https://grch37.rest.ensembl.org'

  constructor(cache: ResponseCache | null) {
    this.cache = cache

    // Configure Bottleneck for VEP rate limits
    this.limiter = new Bottleneck({
      reservoir: API_CONFIG.VEP_HOURLY_LIMIT,
      reservoirRefreshAmount: API_CONFIG.VEP_HOURLY_LIMIT,
      reservoirRefreshInterval: 60 * 60 * 1000, // hourly refresh
      maxConcurrent: 1, // serialize requests for predictability
      minTime: API_CONFIG.VEP_MIN_TIME_MS
    })

    // Retry handling for 429 responses with exponential backoff
    this.limiter.on('failed', async (error, jobInfo) => {
      // Check if error has a message property containing '429'
      const errorMessage =
        error !== null &&
        error !== undefined &&
        typeof error === 'object' &&
        'message' in error &&
        typeof (error as { message: unknown }).message === 'string'
          ? (error as { message: string }).message
          : ''

      if (errorMessage.includes('429') && jobInfo.retryCount < API_CONFIG.VEP_MAX_RETRIES) {
        // The shared backoff, but never sooner than the server's Retry-After (`429:<value>`).
        const asked = retryAfterMs(errorMessage.split('429:')[1] ?? null) ?? 0
        // Asked to wait longer than the cap: fail now rather than hold the queue.
        if (asked > API_CONFIG.RETRY_AFTER_CAP_MS) return null
        return Math.max(asked, backoffDelay(jobInfo.retryCount + 1, API_CONFIG.RETRY_BACKOFF))
      }
      return null // Don't retry for other errors
    })
  }

  /**
   * Fetch variant annotation from VEP API or cache
   *
   * @param chr - Chromosome (1-22, X, Y, MT, or chr-prefixed)
   * @param pos - Genomic position (1-based)
   * @param ref - Reference allele
   * @param alt - Alternate allele
   * @returns VepFetchResult with parsed data or error
   */
  async fetchVariantAnnotation(
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    genomeBuild?: string
  ): Promise<VepFetchResult> {
    // Generate normalized cache key
    const build = resolveVepBuild(genomeBuild)
    const normalizedChr = normalizeChromosome(chr)
    const cacheKey = vepCacheKey(chr, pos, ref, alt, build)

    if (
      !CHROMOSOME_PATTERN.test(normalizedChr) ||
      !SEQUENCE_ALLELE_PATTERN.test(ref) ||
      !SEQUENCE_ALLELE_PATTERN.test(alt) ||
      ref.toUpperCase() === alt.toUpperCase()
    ) {
      return {
        success: false,
        error: 'VEP lookup needs a chromosome and differing sequence alleles',
        offline: false
      }
    }

    const fixture = readApiFixture(
      apiFixturePath([
        'vep',
        `chr${normalizedChr.toLowerCase()}-${pos}-${ref.toLowerCase()}-${alt.toLowerCase()}.json`
      ])
    )
    if (fixture !== null) {
      return this.toResult(VepResponseSchema.parse(fixture), null)
    }

    const cached = await this.cachedAnnotation(chr, pos, ref, alt, build)
    if (cached !== null) return cached

    // Cancel any pending request
    this.cancelPendingRequest()

    // Create new AbortController for this request
    this.abortController = new AbortController()
    const signal = this.abortController.signal

    try {
      // Schedule request with rate limiting
      const rawResponse = await this.limiter.schedule(() =>
        this.makeVepRequest(normalizedChr, pos, ref, alt, build, signal)
      )

      // Validate response with zod
      const data = VepResponseSchema.parse(rawResponse)

      // Cache response with 30-day TTL (actual 27-33 with jitter)
      this.cache?.set(cacheKey, JSON.stringify(rawResponse), 30)

      return this.toResult(data, null)
    } catch (error) {
      // Re-throw AbortError to signal cancellation
      if (error instanceof Error && error.name === 'AbortError') {
        throw error
      }

      // Handle validation errors
      if (
        error !== null &&
        error !== undefined &&
        typeof error === 'object' &&
        'name' in error &&
        error.name === 'ZodError'
      ) {
        return {
          success: false,
          error: 'Invalid VEP response format',
          offline: false
        }
      }

      // Handle other errors
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        offline: false
      }
    }
  }

  /**
   * Make HTTP request to VEP REST API
   *
   * @private
   * @throws Error on 429 (for retry handling)
   * @throws Error on non-OK response
   */
  private async makeVepRequest(
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    build: VepGenomeBuild,
    signal: AbortSignal
  ): Promise<unknown> {
    // Use GET endpoint for single variants (more reliable than POST)
    // URL format: /vep/human/region/{chr}:{start}-{end}:{strand}/{allele}
    // Add parameters for prediction scores:
    // - CADD=1: Request CADD phred scores
    // - sift=b: Request SIFT prediction and score (b = both)
    // - polyphen=b: Request PolyPhen prediction and score (b = both)
    // - hgvs=1: Request HGVS c. and p. notation (written when a transcript is taken over)
    // - mane=1, canonical=1: Request the flags selectPreferredTranscript ranks by
    // Note: REVEL and SpliceAI are NOT available via REST API (require VEP plugins)
    const host = build === 'GRCh37' ? this.baseUrlGrch37 : this.baseUrl
    const url = `${host}/vep/human/region/${vepRegionAllele(chr, pos, ref, alt)}?content-type=application/json&CADD=1&sift=b&polyphen=b&merged=1&hgvs=1&mane=1&canonical=1`

    const response = await apiFetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(API_CONFIG.LOOKUP_TIMEOUT_MS)]),
      headers: {
        'Content-Type': 'application/json'
      }
    })

    // Check for rate limit response
    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After') ?? 'unknown'
      throw new Error(`429:${retryAfter}`)
    }

    // Check for other errors
    if (!response.ok) {
      throw new Error(`VEP API error: ${response.status}`)
    }

    return await response.json()
  }

  /**
   * Cancel any pending VEP request
   * Called when user selects a new variant before previous request completes
   */
  cancelPendingRequest(): void {
    if (this.abortController) {
      this.abortController.abort()
      this.abortController = undefined
    }
  }

  /**
   * The stored annotation of a variant, or null when there is none. The same
   * result shape as a fresh lookup; the IPC handler uses it while offline.
   */
  async cachedAnnotation(
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    genomeBuild?: string
  ): Promise<VepFetchResult | null> {
    const cacheKey = vepCacheKey(chr, pos, ref, alt, genomeBuild)
    const cached = await this.cache?.get(cacheKey)
    if (!cached) return null

    try {
      return this.toResult(VepResponseSchema.parse(JSON.parse(cached.data)), cached.createdAt)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      mainLogger.warn(`Corrupted cache entry for ${cacheKey}: ${message}`, 'api')
      return null
    }
  }

  private toResult(data: VepResponse, cachedAt: number | null): VepFetchResult {
    return {
      success: true,
      data,
      cacheInfo: { cached: cachedAt !== null, cachedAt },
      preferredTranscript: this.selectPreferredTranscript(data),
      allTranscripts: this.getAllTranscripts(data)
    }
  }

  /** The preferred transcript when the variant's own gene is not known here. */
  selectPreferredTranscript(response: VepResponse): VepTranscriptConsequence | null {
    return selectPreferredVepTranscript(this.getAllTranscripts(response))
  }

  /**
   * Get all transcripts from VEP response
   * For UI dropdown to show all available transcripts
   *
   * @param response - VEP response array
   * @returns Array of all transcripts
   */
  getAllTranscripts(response: VepResponse): VepTranscriptConsequence[] {
    return response[0]?.transcript_consequences || []
  }

  /**
   * Extract prediction scores from transcript
   * Calculates SpliceAI max delta from 4 individual delta scores
   *
   * @param transcript - VEP transcript consequence
   * @returns Object with available scores (undefined for missing)
   */
  extractScores(transcript: VepTranscriptConsequence): ExtractedScores {
    // Calculate SpliceAI max delta from 4 individual delta scores
    const spliceai_max_delta = getSpliceAIMaxDelta(
      transcript.spliceai_pred_ds_ag,
      transcript.spliceai_pred_ds_al,
      transcript.spliceai_pred_ds_dg,
      transcript.spliceai_pred_ds_dl
    )

    return {
      cadd_phred: transcript.cadd_phred,
      revel_score: transcript.revel_score,
      spliceai_max_delta,
      sift_prediction: transcript.sift_prediction,
      polyphen_prediction: transcript.polyphen_prediction,
      gnomad_af: transcript.gnomad_af
    }
  }

  /**
   * Clear all cached VEP responses
   * For settings page "Clear VEP cache" button
   */
  async clearCache(): Promise<void> {
    await this.cache?.clearByPrefix('vep:')
  }
}
