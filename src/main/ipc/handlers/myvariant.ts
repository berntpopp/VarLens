import { wrapHandler } from '../errorHandler'
import type { HandlerDependencies } from '../types'
import {
  MyVariantApiClient,
  buildMyVariantHgvs,
  resolveMyVariantAssembly
} from '../../services/api/MyVariantApiClient'
import { ApiCache } from '../../services/api/ApiCache'
import { networkStatus } from '../../services/network/NetworkStatus'
import { VariantCoordsSchema } from '../../../shared/types/ipc-schemas'
import { mainLogger } from '../../services/MainLogger'

/**
 * MyVariant.info IPC handlers
 * Channels: myvariant:fetch, myvariant:clearCache
 */

// Singleton instances - lazy initialization
let myVariantClient: MyVariantApiClient | null = null
let apiCache: ApiCache | null = null

export function registerMyVariantHandlers({ ipcMain, getDb }: HandlerDependencies): void {
  function getMyVariantClient(): MyVariantApiClient {
    if (!myVariantClient) {
      apiCache = new ApiCache(() => getDb().database)
      myVariantClient = new MyVariantApiClient(apiCache)
    }
    return myVariantClient
  }

  /**
   * Fetch variant scores from myvariant.info
   * Returns REVEL, CADD, SIFT, PolyPhen, AlphaMissense scores
   */
  ipcMain.handle(
    'myvariant:fetch',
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
          mainLogger.error(
            `Invalid myvariant:fetch params: ${validated.error.message}`,
            'myvariant'
          )
          throw new Error('Invalid parameters')
        }

        const client = getMyVariantClient()
        const assembly = resolveMyVariantAssembly(validated.data.genomeBuild)
        const isOnline = networkStatus.getStatus()

        // If offline, try to get cached data
        if (!isOnline) {
          const hgvs = buildMyVariantHgvs(
            validated.data.chr,
            validated.data.pos,
            validated.data.ref,
            validated.data.alt
          )
          const cacheKey = `myvariant:${assembly}:${hgvs}`
          const cached = client.getCached(cacheKey)

          if (cached) {
            return {
              success: true,
              scores: client.extractScores(cached.data),
              cacheInfo: {
                cached: true,
                cachedAt: cached.createdAt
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
        return await client.fetchVariantScores(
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
   * Clear myvariant cache
   */
  ipcMain.handle('myvariant:clearCache', async () => {
    return wrapHandler(async () => {
      if (myVariantClient) {
        myVariantClient.clearCache()
      }
      return { success: true }
    })
  })
}
