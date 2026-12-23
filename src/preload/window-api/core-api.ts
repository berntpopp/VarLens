import { ipcRenderer } from 'electron'
import type { PreloadDomainApis } from './domains'
import { requestRendererPerfSnapshot, subscribeToIpcEvent } from './events'
import type { MainPerfSnapshot } from '../../shared/types/perf'
import type { WindowAPI } from '../../shared/types/api'

type CoreWindowApi = Pick<
  WindowAPI,
  | 'cases'
  | 'variants'
  | 'import'
  | 'system'
  | 'export'
  | 'shell'
  | 'database'
  | 'batchImport'
  | 'cohort'
  | 'annotations'
  | 'vep'
  | 'hpo'
  | 'myvariant'
  | 'spliceai'
  | 'logs'
  | 'updater'
  | 'perf'
>

/**
 * Domain bindings are exposed as they are; only what a domain module does not
 * hold (events, flat channels) is added here. Do not re-wrap a domain method:
 * TypeScript accepts a wrapper that takes fewer parameters, so a new argument
 * is dropped without an error (`genomeBuild`, `setupPassphrase`).
 */
export function createCoreApi(domains: PreloadDomainApis): CoreWindowApi {
  return {
    cases: domains.casesDomain,

    variants: {
      ...domains.variantsDomain,
      shortlist: (params) => ipcRenderer.invoke('variants:shortlist', params),
      onAnnotationChanged: (callback) => subscribeToIpcEvent('variants:annotationChanged', callback)
    },

    import: {
      ...domains.importDomain,
      onProgress: (callback) => subscribeToIpcEvent('import:progress', callback)
    },

    system: {
      getVersion: () => ipcRenderer.invoke('system:version'),
      getCpuCount: () => ipcRenderer.invoke('system:getCpuCount'),
      setWorkerThreads: (count) => ipcRenderer.invoke('system:setWorkerThreads', count),
      getCapabilities: () => ipcRenderer.invoke('system:capabilities')
    },

    export: {
      ...domains.exportDomain,
      onProgress: (callback) => subscribeToIpcEvent('export:progress', callback)
    },

    shell: {
      openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
      updateDomains: (domains) => ipcRenderer.invoke('shell:updateUserDomains', domains)
    },

    database: domains.databaseDomain,

    batchImport: {
      ...domains.batchImportDomain,
      onProgress: (callback) => subscribeToIpcEvent('batch-import:progress', callback),
      onComplete: (callback) => subscribeToIpcEvent('batch-import:complete', callback),
      onFileComplete: (callback) => subscribeToIpcEvent('batch-import:fileComplete', callback)
    },

    cohort: {
      ...domains.cohortDomain,
      onAssociationProgress: (callback) =>
        subscribeToIpcEvent('cohort:geneBurdenProgress', callback),
      // One window, which keeps its call: there is no analysis of another page.
      resumeAssociation: () => Promise.resolve(null),
      onSummaryRebuilt: (callback) => subscribeToIpcEvent('cohort:summaryRebuilt', callback)
    },

    annotations: domains.annotationsDomain,
    vep: domains.vepDomain,
    hpo: domains.hpoDomain,
    myvariant: domains.myvariantDomain,
    spliceai: domains.spliceaiDomain,

    logs: {
      onMessage: (callback) => subscribeToIpcEvent('logs:message', callback)
    },

    updater: {
      checkForUpdate: () => ipcRenderer.invoke('updater:check'),
      downloadUpdate: () => ipcRenderer.invoke('updater:download'),
      installUpdate: () => ipcRenderer.invoke('updater:install'),
      getStatus: () => ipcRenderer.invoke('updater:status'),
      onStatusChange: (callback) => subscribeToIpcEvent('updater:status', callback)
    },

    perf: {
      reportInteractive: () => ipcRenderer.send('perf:interactive'),
      getSnapshot: async () => {
        const [mainSnapshot, rendererSnapshot] = await Promise.all([
          ipcRenderer.invoke('perf:mainSnapshot') as Promise<MainPerfSnapshot>,
          requestRendererPerfSnapshot('get')
        ])

        return {
          capturedAt: new Date().toISOString(),
          main: mainSnapshot,
          renderer: rendererSnapshot
        }
      },
      resetSnapshot: async () => {
        await requestRendererPerfSnapshot('reset')
      },
      isEnabled: () => process.env.VARLENS_PERF_MODE === '1'
    } as WindowAPI['perf']
  }
}
