import { wrapHandler } from '../errorHandler'
import type { HandlerDependencies } from '../types'
import {
  SpliceAIApiClient,
  buildSpliceAiVariantId,
  resolveSpliceAiAssembly
} from '../../services/api/SpliceAIApiClient'
import { ApiCache } from '../../services/api/ApiCache'
import { networkStatus } from '../../services/network/NetworkStatus'
import { VariantCoordsSchema } from '../../../shared/types/ipc-schemas'
import { mainLogger } from '../../services/MainLogger'

/**
 * SpliceAI Lookup (Broad Institute) IPC handlers
 * Channels: spliceai:fetch, spliceai:clearCache
 */

// Singleton instances - lazy initialization
let spliceAIClient: SpliceAIApiClient | null = null
let apiCache: ApiCache | null = null

export function registerSpliceAIHandlers({ ipcMain, getDb }: HandlerDependencies): void {
  function getSpliceAIClient(): SpliceAIApiClient {
    if (!spliceAIClient) {
      apiCache = new ApiCache(() => getDb().database)
      spliceAIClient = new SpliceAIApiClient(apiCache)
    }
    return spliceAIClient
  }

  /**
   * Fetch SpliceAI scores from Broad Institute API
   * Returns delta scores for acceptor/donor gain/loss
   */
  ipcMain.handle(
    'spliceai:fetch',
    async (
      _event,
      chr: unknown,
      pos: unknown,
      ref: unknown,
      alt: unknown,
      genomeBuild?: unknown
    ) => {
      return wrapHandler(async () => {
        // ANTI-07: Runtime validation at IPC boundary
        const validated = VariantCoordsSchema.safeParse({ chr, pos, ref, alt, genomeBuild })
        if (!validated.success) {
          mainLogger.error(`Invalid spliceai:fetch params: ${validated.error.message}`, 'spliceai')
          throw new Error('Invalid parameters')
        }

        const client = getSpliceAIClient()
        const assembly = resolveSpliceAiAssembly(validated.data.genomeBuild)
        const isOnline = networkStatus.getStatus()

        // If offline, try to get cached data
        if (!isOnline) {
          const variantId = buildSpliceAiVariantId(
            validated.data.chr,
            validated.data.pos,
            validated.data.ref,
            validated.data.alt
          )
          const cacheKey = `spliceai:${assembly}:${variantId}`
          const cached = client.getCached(cacheKey)

          if (cached) {
            const scores = client.extractScores(cached.data)
            if (scores) {
              return {
                success: true,
                scores,
                cacheInfo: {
                  cached: true,
                  cachedAt: cached.createdAt
                }
              }
            }
          }

          return {
            success: false,
            error: 'No network connection and no cached data available',
            offline: true
          }
        }

        // Online - fetch normally
        return await client.fetchSpliceAIScores(
          validated.data.chr,
          validated.data.pos,
          validated.data.ref,
          validated.data.alt,
          assembly
        )
      })
    }
  )

  /**
   * Clear SpliceAI cache
   */
  ipcMain.handle('spliceai:clearCache', async () => {
    return wrapHandler(async () => {
      if (spliceAIClient) {
        spliceAIClient.clearCache()
      }
      return { success: true }
    })
  })
}
