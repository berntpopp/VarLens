import { wrapHandler } from '../errorHandler'
import type { HandlerDependencies } from '../types'
import { MyVariantApiClient, resolveMyVariantAssembly } from '../../services/api/MyVariantApiClient'
import { ApiCache } from '../../services/api/ApiCache'
import { OFFLINE_WITHOUT_CACHE } from '../../services/api/offline-result'
import { networkStatus } from '../../services/network/NetworkStatus'
import { VariantCoordsSchema } from '../../../shared/types/ipc-schemas'
import type { MyVariantFetchResult } from '../../../shared/types/api-enrichment'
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
      return wrapHandler(async (): Promise<MyVariantFetchResult> => {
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

        // If offline, answer from the cache
        if (!isOnline) {
          const { chr, pos, ref, alt } = validated.data
          return client.cachedScores(chr, pos, ref, alt, assembly) ?? OFFLINE_WITHOUT_CACHE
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
