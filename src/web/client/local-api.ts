/**
 * Web-client implementations of every `adapter` method in the parity
 * manifest: browser upload pickers, streamed downloads, server-sent events and
 * pure client equivalents. Typed against `WindowAPI`, so a signature drift is a
 * compile error; tests/shared/ipc/web-client-coverage.test.ts checks that this
 * table covers exactly the manifest's adapter methods.
 */
import type { AnnotationChangeEvent, WindowAPI } from '../../shared/types/api'
import type { CaseChangeEvent } from '../../shared/types/case-events'
import { isIpcError, type IpcResult } from '../../shared/types/errors'
import {
  exportCohortDownload,
  exportPanelBedDownload,
  exportVariantsDownload
} from './export-download'
import { subscribeWebEvent } from './sse'
import { CLIENT_ID, httpInvoke } from './transport'
import { pickAndUploadFiles, uploadImportFiles } from './uploads'
import { newRunId, resumeAssociation, startBatchImportRun, startRun } from './web-run'

declare const __APP_VERSION__: string

export type LocalApi = { readonly [D in keyof WindowAPI]?: Partial<WindowAPI[D]> }

const IMPORT_ACCEPT = '.vcf,.vcf.gz,.json,.json.gz,.gz'

import { isUrlSafeForExternal, setUserDomains } from '../../shared/utils/url-validation'

export { isUrlSafeForExternal }

const shell: WindowAPI['shell'] = {
  openExternal: (url) => {
    if (!isUrlSafeForExternal(url)) {
      return Promise.resolve({ success: false, error: 'URL not allowed' })
    }
    window.open(url, '_blank', 'noopener,noreferrer')
    return Promise.resolve({ success: true })
  },
  updateDomains: (domains) => {
    setUserDomains(domains)
    return Promise.resolve()
  }
}

// ---------------------------------------------------------------------------
// Upload pickers
// ---------------------------------------------------------------------------

async function pickOne(accept: string): Promise<string | null> {
  const refs = await pickAndUploadFiles({ multiple: false, accept })
  return refs[0] ?? null
}

// Accepted at once with a run id; the result arrives by event (or status poll).
const RUN_DEPS = { invoke: httpInvoke, subscribe: subscribeWebEvent }

const importApi: Partial<WindowAPI['import']> = {
  start: (filePath, caseName, vcfOptions) => {
    const runId = newRunId()
    const args = [filePath, caseName, vcfOptions, runId]
    return startRun({ kind: 'import', method: 'start', args, runId }, RUN_DEPS)
  },
  startMultiFile: (caseName, files, vcfOptions, filters) => {
    const runId = newRunId()
    const args = [caseName, files, vcfOptions, filters, runId]
    return startRun({ kind: 'import', method: 'startMultiFile', args, runId }, RUN_DEPS)
  },
  onProgress: (callback) => subscribeWebEvent('import:progress', callback),
  selectFile: () => pickOne(IMPORT_ACCEPT),
  selectFiles: () => pickAndUploadFiles({ multiple: true, accept: IMPORT_ACCEPT }),
  selectBedFile: () => pickOne('.bed,.bed.gz,.gz'),
  enrollDroppedFiles: async (files) =>
    (await uploadImportFiles(files, IMPORT_ACCEPT)).map((file) => file.ref)
}

const batchImportApi: Partial<WindowAPI['batchImport']> = {
  start: (filePaths, duplicateStrategy, stripText, runId, fallbackGenomeBuild, options) =>
    startBatchImportRun(
      [filePaths, duplicateStrategy, stripText, runId, fallbackGenomeBuild, options],
      RUN_DEPS
    ),
  onProgress: (callback) => subscribeWebEvent('batch-import:progress', callback),
  onComplete: (callback) => subscribeWebEvent('batch-import:complete', callback),
  onFileComplete: (callback) => subscribeWebEvent('batch-import:fileComplete', callback),
  selectFiles: () => pickAndUploadFiles({ multiple: true, accept: IMPORT_ACCEPT }),
  selectFolder: () =>
    pickAndUploadFiles({ multiple: true, directory: true, accept: IMPORT_ACCEPT }),
  selectZip: async () => {
    const filePath = await pickOne('.zip')
    if (filePath === null) return null
    // Not testZipPassword(ref, ''): that is false for a plain ZIP too (P-08).
    const inspected = await httpInvoke('batch-import', 'inspectZip', [filePath])
    if (isIpcError(inspected)) return inspected
    return { filePath, isEncrypted: (inspected as { isEncrypted: boolean }).isEncrypted }
  }
}

/** The answer of the desktop calls: how many cases were deleted. */
async function deleteCases(method: string, target: unknown[]): Promise<IpcResult<number>> {
  const runId = newRunId()
  const ended = await startRun<{ deleted: number }>(
    { kind: 'case-delete', method, args: [...target, runId], runId },
    RUN_DEPS
  )
  return isIpcError(ended) ? ended : ended.deleted
}

// ---------------------------------------------------------------------------
// Runtime services with a browser equivalent
// ---------------------------------------------------------------------------

/** Subscribes to changes of shared rows, and tells this tab's own from the others'. */
const subscribeChanges = <T extends { elsewhere?: boolean }>(
  type: string,
  callback: (event: T) => void
): (() => void) =>
  subscribeWebEvent<T & { origin?: string }>(type, ({ origin, ...event }) =>
    callback({ ...(event as unknown as T), elsewhere: origin !== CLIENT_ID })
  )

export const LOCAL_API: LocalApi = {
  cases: {
    delete: async (caseId) => {
      const deleted = await deleteCases('delete', [caseId])
      return isIpcError(deleted) ? deleted : undefined
    },
    deleteBatch: (caseIds) => deleteCases('deleteBatch', [caseIds]),
    deleteAll: () => deleteCases('deleteAll', [])
  },
  variants: {
    onAnnotationChanged: (callback) =>
      subscribeChanges<AnnotationChangeEvent>('variants:annotationChanged', callback)
  },
  caseMetadata: {
    onChanged: (callback) => subscribeChanges<CaseChangeEvent>('case-metadata:changed', callback)
  },
  import: importApi,
  batchImport: batchImportApi,
  cohort: {
    runAssociation: (config) => {
      const runId = newRunId()
      const args = [config, runId]
      return startRun({ kind: 'association', method: 'runAssociation', args, runId }, RUN_DEPS)
    },
    resumeAssociation: (onFound) => resumeAssociation(onFound, RUN_DEPS),
    onSummaryRebuilt: (callback) => subscribeWebEvent('cohort:summaryRebuilt', callback),
    onAssociationProgress: (callback) => subscribeWebEvent('cohort:geneBurdenProgress', callback)
  },
  jobs: {
    // `jobs:changed` is a push event (desktop IPC event / web SSE), never an RPC.
    onChanged: (callback) => subscribeWebEvent('jobs:changed', callback)
  },
  export: {
    // Streamed browser downloads (export-download.ts). The browser's download
    // manager owns a running export: cancelling it there closes the socket,
    // which ends the server-side query stream, so `cancel` has nothing to stop.
    variants: (caseId, filters, caseName, options) =>
      exportVariantsDownload(caseId, filters, caseName, options),
    cohort: (params, options) => exportCohortDownload(params, options),
    cancel: () => Promise.resolve({ cancelled: false }),
    onProgress: (callback) => subscribeWebEvent('export:progress', callback)
  },
  panels: {
    // Signed single-use BED download; the rest of panel tooling is RPC.
    exportBed: (panelId, assembly, paddingBp) =>
      exportPanelBedDownload(panelId, assembly, paddingBp)
  },
  shell,
  system: {
    getVersion: () => Promise.resolve({ app: __APP_VERSION__, electron: 'web' })
  },
  perf: {
    // Electron startup-perf milestones and the perf harness are desktop-only.
    reportInteractive: () => undefined,
    isEnabled: () => false
  }
}
