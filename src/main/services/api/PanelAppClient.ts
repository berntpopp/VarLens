/**
 * PanelApp API client for searching and fetching gene panels
 *
 * Supports both Genomics England (UK) and PanelApp Australia.
 * Uses Node.js built-in fetch with 15s timeout.
 *
 * API docs:
 * - UK: https://panelapp.genomicsengland.co.uk/api/v1/
 * - AU: https://panelapp-aus.org/api/v1/
 */

import { z } from 'zod'
import { mainLogger } from '../MainLogger'
import { API_CONFIG } from '../../../shared/config'
import { apiFetch } from './http-fetch'
import { UpstreamError } from './upstream-error'

// ---------------------------------------------------------------------------
// Zod schemas for runtime validation of API responses
// ---------------------------------------------------------------------------

const PanelAppGeneSchema = z
  .object({
    gene_data: z.object({
      gene_symbol: z.string(),
      hgnc_id: z.string(),
      gene_name: z.string().optional()
    }),
    confidence_level: z.string(),
    mode_of_inheritance: z.string().optional(),
    phenotypes: z.array(z.string()).optional()
  })
  .passthrough()

const PanelAppPanelResponseSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    version: z.string(),
    genes: z.array(PanelAppGeneSchema),
    stats: z.object({ number_of_genes: z.number() }).passthrough()
  })
  .passthrough()

const PanelAppSearchResponseSchema = z
  .object({
    count: z.number(),
    results: z.array(
      z
        .object({
          id: z.number(),
          name: z.string(),
          version: z.string().optional(),
          disease_group: z.string().optional(),
          disease_sub_group: z.string().optional(),
          status: z.string().optional(),
          relevant_disorders: z.array(z.string()).optional(),
          stats: z.object({ number_of_genes: z.number() }).passthrough().optional(),
          types: z.array(z.object({ name: z.string(), slug: z.string() })).optional()
        })
        .passthrough()
    )
  })
  .passthrough()

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

import type {
  PanelAppRegion,
  PanelAppSearchResponse,
  PanelAppSearchResult
} from '../../../shared/types/panels'
export type { PanelAppSearchResult }

export interface PanelAppGene {
  gene_data: {
    gene_symbol: string
    hgnc_id: string
    gene_name: string
  }
  confidence_level: string
  mode_of_inheritance: string
  phenotypes: string[]
}

export interface PanelAppPanel {
  id: number
  name: string
  version: string
  genes: PanelAppGene[]
  stats: { number_of_genes: number }
  region: 'uk' | 'aus'
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BASE_URLS: Record<'uk' | 'aus', string> = {
  uk: 'https://panelapp.genomicsengland.co.uk/api/v1',
  aus: 'https://panelapp-aus.org/api/v1'
}

const SERVICE_NAMES: Record<PanelAppRegion, string> = {
  uk: 'PanelApp UK',
  aus: 'PanelApp Australia'
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class PanelAppClient {
  /**
   * Search panels by keyword across one or both PanelApp instances.
   *
   * @param keyword - Search term for panel name
   * @param region  - 'uk', 'aus', or 'both' (parallel query)
   * @returns The panels found, plus the regions that could not be searched
   * @throws UpstreamError when no requested region could be searched
   */
  async searchPanels(
    keyword: string,
    region: 'uk' | 'aus' | 'both'
  ): Promise<PanelAppSearchResponse> {
    const regions: PanelAppRegion[] = region === 'both' ? ['uk', 'aus'] : [region]
    const response: PanelAppSearchResponse = { results: [], failures: [] }
    const errors: UpstreamError[] = []

    const searches = await Promise.allSettled(
      regions.map((name) => this.searchSingleRegion(keyword, name))
    )
    searches.forEach((search, index) => {
      if (search.status === 'fulfilled') {
        response.results.push(...search.value)
        return
      }
      const name = regions[index]
      const error = UpstreamError.from(SERVICE_NAMES[name], search.reason)
      mainLogger.warn(`PanelApp ${name} search failed: ${error.message}`, 'api')
      errors.push(error)
      response.failures.push({ region: name, message: error.userMessage })
    })

    if (errors.length === regions.length) {
      throw new UpstreamError(
        errors.map((error) => error.message).join('; '),
        errors.map((error) => error.userMessage).join(' '),
        { cause: errors[0] }
      )
    }
    return response
  }

  /**
   * Fetch a full panel (including genes) by ID from a specific region.
   *
   * @param panelId - Panel numeric ID
   * @param region  - 'uk' or 'aus'
   */
  async getPanel(panelId: number, region: 'uk' | 'aus'): Promise<PanelAppPanel> {
    const base = BASE_URLS[region]
    const url = `${base}/panels/${panelId}/?format=json`

    mainLogger.debug(`PanelApp getPanel: ${url}`, 'api')

    const rawData = await this.fetchJson(url, region)
    const parseResult = PanelAppPanelResponseSchema.safeParse(rawData)
    if (!parseResult.success) {
      throw UpstreamError.invalidResponse(
        SERVICE_NAMES[region],
        `PanelApp panel response validation failed: ${parseResult.error.message}`
      )
    }
    return this.mapPanelResponse(parseResult.data as Record<string, unknown>, region)
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  private async searchSingleRegion(
    keyword: string,
    region: 'uk' | 'aus'
  ): Promise<PanelAppSearchResult[]> {
    const base = BASE_URLS[region]
    const url = `${base}/panels/?name=${encodeURIComponent(keyword)}&format=json`

    mainLogger.debug(`PanelApp search: ${url}`, 'api')

    const parseResult = PanelAppSearchResponseSchema.safeParse(await this.fetchJson(url, region))
    if (!parseResult.success) {
      throw UpstreamError.invalidResponse(
        SERVICE_NAMES[region],
        `PanelApp search response validation failed: ${parseResult.error.message}`
      )
    }
    const results = parseResult.data.results ?? []

    return results.map((r) => this.mapSearchResult(r as Record<string, unknown>, region))
  }

  private mapSearchResult(
    raw: Record<string, unknown>,
    region: 'uk' | 'aus'
  ): PanelAppSearchResult {
    const stats = (raw.stats as Record<string, unknown>) ?? {}
    const types = Array.isArray(raw.types)
      ? (raw.types as Array<{ name: string; slug: string }>)
      : []
    const disorders = Array.isArray(raw.relevant_disorders)
      ? (raw.relevant_disorders as string[])
      : []

    return {
      id: raw.id as number,
      name: (raw.name as string) ?? '',
      version: (raw.version as string) ?? '',
      disease_group: (raw.disease_group as string) ?? '',
      disease_sub_group: (raw.disease_sub_group as string) ?? '',
      status: (raw.status as string) ?? '',
      relevant_disorders: disorders,
      stats: {
        number_of_genes: (stats.number_of_genes as number) ?? 0
      },
      types,
      region
    }
  }

  private mapPanelResponse(raw: Record<string, unknown>, region: 'uk' | 'aus'): PanelAppPanel {
    const rawGenes = Array.isArray(raw.genes) ? (raw.genes as Array<Record<string, unknown>>) : []
    const stats = (raw.stats as Record<string, unknown>) ?? {}

    const genes: PanelAppGene[] = rawGenes.map((g) => {
      const geneData = (g.gene_data as Record<string, unknown>) ?? {}
      return {
        gene_data: {
          gene_symbol: (geneData.gene_symbol as string) ?? '',
          hgnc_id: (geneData.hgnc_id as string) ?? '',
          gene_name: (geneData.gene_name as string) ?? ''
        },
        confidence_level: (g.confidence_level as string) ?? '',
        mode_of_inheritance: (g.mode_of_inheritance as string) ?? '',
        phenotypes: Array.isArray(g.phenotypes) ? (g.phenotypes as string[]) : []
      }
    })

    return {
      id: raw.id as number,
      name: (raw.name as string) ?? '',
      version: (raw.version as string) ?? '',
      genes,
      stats: {
        number_of_genes: (stats.number_of_genes as number) ?? 0
      },
      region
    }
  }

  // The timeout signal stays attached to the response, so it also bounds the body read.
  private async fetchJson(url: string, region: PanelAppRegion): Promise<unknown> {
    try {
      const response = await apiFetch(url, {
        signal: AbortSignal.timeout(API_CONFIG.LOOKUP_TIMEOUT_MS),
        headers: { Accept: 'application/json' }
      })
      if (!response.ok) {
        throw UpstreamError.http(
          SERVICE_NAMES[region],
          `PanelApp API error: ${response.status} ${response.statusText}`,
          response.status
        )
      }
      return await response.json()
    } catch (error) {
      throw UpstreamError.from(SERVICE_NAMES[region], error)
    }
  }
}
