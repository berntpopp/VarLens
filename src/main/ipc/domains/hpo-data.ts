import type { IpcMain } from 'electron'
import { HPO_DATA_CONFIG } from '../../../shared/config/hpo-data.config'
import { HPO_DATA_CHANNELS } from '../../../shared/ipc/domains/hpo-data'
import type { HpoDataUpdateResult } from '../../../shared/types/hpo-data'
import { apiFetchUpTo } from '../../services/api/http-fetch'
import { networkStatus } from '../../services/network/NetworkStatus'
import { runHpoBuild } from '../../services/phenotype/hpo-build-worker-client'
import { updateHpoData } from '../../services/phenotype/hpo-data-update'
import { resolveHpoDbPath } from '../../services/phenotype/hpo-similarity-db'
import { getDatabaseManager } from '../../database'
import { tryResolveGeneRefDbPath } from '../../database/geneReferenceLoader'
import {
  explainHpoGene,
  getHpoDataStatus,
  HpoExplainGeneArgsSchema
} from '../handlers/hpo-data-logic'
import { mainLogger } from '../../services/MainLogger'
import { wrapHandler } from '../errorHandler'

let updating: Promise<HpoDataUpdateResult> | null = null

export function registerHpoDataDomain(ipcMain: IpcMain): void {
  ipcMain.handle(HPO_DATA_CHANNELS.status, async () => wrapHandler(async () => getHpoDataStatus()))

  ipcMain.handle(HPO_DATA_CHANNELS.explainGene, async (_event, ...args: unknown[]) =>
    wrapHandler(async () =>
      explainHpoGene(
        getDatabaseManager().getCurrentSession(),
        ...HpoExplainGeneArgsSchema.parse(args)
      )
    )
  )

  ipcMain.handle(HPO_DATA_CHANNELS.update, async () =>
    wrapHandler(async () => {
      const dbPath = resolveHpoDbPath()
      if (dbPath === null) throw new Error('HPO data location is not configured')
      // One update at a time: both would write the same `<db>.tmp`.
      updating ??= updateHpoData({
        fetch: apiFetchUpTo(HPO_DATA_CONFIG.maxDownloadBytes),
        isOnline: () => networkStatus.getStatus(),
        dbPath,
        build: runHpoBuild,
        geneRefPath: tryResolveGeneRefDbPath() ?? null
      }).finally(() => (updating = null))
      const result = await updating
      mainLogger.info(result.message, 'hpo-data')
      if (result.success) {
        // Reload the index where shortlists are scored, off the request path.
        void Promise.resolve()
          .then(() =>
            getDatabaseManager()
              .getCurrentSession()
              .getReadExecutor()
              .execute({ type: 'hpo:prewarm', params: [] })
          )
          .catch((error: unknown) =>
            mainLogger.warn(`HPO index prewarm after update failed: ${String(error)}`, 'hpo-data')
          )
      }
      return result
    })
  )
}
