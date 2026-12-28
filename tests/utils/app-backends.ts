/**
 * The whole application below the renderer, once per backend, behind the one
 * `WindowAPI` the renderer calls:
 *
 *   desktop  real preload -> real IPC handlers -> SQLite, with the real worker
 *            threads (bundled by esbuild, no `out/` build needed)
 *   web      real browser client -> HTTP dispatcher (`buildApp`) -> PostgreSQL
 *
 * A test written against {@link AppBackend} covers the seams that per-layer
 * tests stub: payload validation, serialisation, worker hops and file output.
 * PostgreSQL needs VARLENS_RUN_POSTGRES_E2E=1 and a reachable VARLENS_PG_URL.
 *
 * Import this module before any `src/main` module: it mocks `electron`.
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { vi } from 'vitest'
import * as XLSX from 'xlsx'

import type { BatchResult, DuplicateChoice, WindowAPI } from '../../src/shared/types/api'
import { unwrapIpcResult } from '../../src/shared/types/errors'
import type { AssociationResults } from '../../src/main/statistics/types'
import { SAME_ORIGIN_HEADERS, startWebDriver } from '../web-gate/helpers/web-driver'
import { bundleWorker } from './bundle-worker'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  userData: '',
  manager: null as unknown,
  /** Worker bundles by the file name the app asks for. */
  workers: new Map<string, string>()
}))

vi.mock('electron', () => {
  const canceled = async (): Promise<unknown> => ({ canceled: true, filePaths: [] })
  const window = { isDestroyed: () => false, webContents: { send: () => undefined } }
  return {
    app: {
      getPath: () => electron.userData,
      getAppPath: () => process.cwd(),
      getVersion: () => '0.0.0',
      getName: () => 'varlens',
      isPackaged: false,
      on: () => undefined
    },
    ipcMain: {
      handle: (channel: string, handler: Handler) => electron.handlers.set(channel, handler),
      on: () => undefined,
      removeHandler: () => undefined
    },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        const handler = electron.handlers.get(channel)
        if (handler === undefined) throw new Error(`No handler registered for '${channel}'`)
        const event = { sender: { id: 1 }, senderFrame: { url: 'file:///index.html' } }
        // Electron clones both ways; a class instance never crosses.
        return structuredClone(await handler(event, ...structuredClone(args)))
      },
      on: () => undefined,
      send: () => undefined,
      removeListener: () => undefined
    },
    webUtils: { getPathForFile: () => '' },
    BrowserWindow: { getAllWindows: () => [window], getFocusedWindow: () => null },
    dialog: { showOpenDialog: vi.fn(canceled), showSaveDialog: vi.fn(canceled) },
    shell: { openExternal: async () => undefined, showItemInFolder: () => undefined },
    net: { isOnline: () => false },
    safeStorage: { isEncryptionAvailable: () => false }
  }
})

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: true } }))

vi.mock('electron-updater', () => ({
  autoUpdater: {
    on: () => undefined,
    checkForUpdates: async () => null,
    downloadUpdate: async () => [],
    quitAndInstall: () => undefined
  }
}))

/** `<dir>/import-worker.js` exists only in a build: run the bundle made for the test. */
vi.mock('worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>()
  class Worker extends actual.Worker {
    constructor(file: string | URL, options?: import('node:worker_threads').WorkerOptions) {
      const name = String(file).split(/[\\/]/).pop() ?? ''
      super(electron.workers.get(name) ?? file, options)
    }
  }
  return { ...actual, default: { ...actual, Worker }, Worker }
})

vi.mock('../../src/main/storage/postgres/PostgresImportWorkerClient', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/main/storage/postgres/PostgresImportWorkerClient')
    >()
  class PostgresImportWorkerClient extends actual.PostgresImportWorkerClient {
    constructor() {
      super({ workerPathCandidates: [electron.workers.get('postgres-import-worker.js') ?? ''] })
    }
  }
  return { ...actual, PostgresImportWorkerClient }
})

vi.mock('../../src/main/database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabaseManager: () => electron.manager,
  getDatabaseService: () => (electron.manager as { getCurrent: () => unknown }).getCurrent()
}))

const DESKTOP_WORKERS = {
  'db-worker.js': 'src/main/workers/db-worker.ts',
  'delete-worker.js': 'src/main/workers/delete-worker.ts',
  'export-worker.js': 'src/main/workers/export-worker.ts',
  'import-worker.js': 'src/main/workers/import-worker.ts',
  'rebuild-summary-worker.js': 'src/main/workers/rebuild-summary-worker.ts',
  'statistics-worker.js': 'src/main/statistics/worker.ts'
}

export interface ExportedWorkbook {
  /** Data rows by column header. */
  rows: Array<Record<string, unknown>>
  /** The "Export Info" sheet, label -> value. */
  info: Record<string, unknown>
}

type CohortParams = Parameters<WindowAPI['cohort']['getVariants']>[0]
type CaseFilters = Parameters<WindowAPI['variants']['query']>[1]

export interface AppBackend {
  readonly api: WindowAPI
  /** Pick the file as the user does and import it as a new case. */
  importFile(filePath: string, caseName: string): Promise<{ caseId: number; variantCount: number }>
  batchImport(filePaths: string[], strategy: DuplicateChoice): Promise<BatchResult>
  exportCase(caseId: number, filters: CaseFilters): Promise<ExportedWorkbook>
  exportCohort(params: CohortParams): Promise<ExportedWorkbook>
  close(): Promise<void>
}

function readWorkbook(content: Buffer): ExportedWorkbook {
  const book = XLSX.read(content, { type: 'buffer' })
  const info = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets['Export Info'], { header: 1 })
  return {
    rows: XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { defval: null }),
    info: Object.fromEntries(info.filter((r) => r.length > 0).map(([k, v]) => [String(k), v]))
  }
}

async function bundleWorkers(workers: Record<string, string>): Promise<void> {
  await Promise.all(
    Object.entries(workers).map(async ([name, entry]) =>
      electron.workers.set(name, await bundleWorker(entry))
    )
  )
}

export async function startDesktop(): Promise<AppBackend> {
  const dir = mkdtempSync(join(tmpdir(), 'varlens-desktop-'))
  electron.userData = dir
  Object.defineProperty(process, 'resourcesPath', { value: dir, configurable: true })
  await bundleWorkers(DESKTOP_WORKERS)

  const { dialog, ipcRenderer } = await import('electron')
  const { DbPool } = await import('../../src/main/database/DbPool')
  const { DatabaseManager } = await import('../../src/main/services/DatabaseManager')
  const { RecentDatabasesService } = await import('../../src/main/services/RecentDatabasesService')
  const { registerIpcHandlers } = await import('../../src/main/ipc')
  const { databaseSwitchGate } = await import('../../src/preload/database-switch-gate')
  const { createWindowApi } = await import('../../src/preload/window-api/create-window-api')

  const init = DbPool.prototype.init
  vi.spyOn(DbPool.prototype, 'init').mockImplementation(function (this: never, path, key, opts) {
    const workerPath = electron.workers.get('db-worker.js')
    return init.call(this, path, key, { ...opts, workerPath, maxThreads: 1 })
  })
  const manager = new DatabaseManager(new RecentDatabasesService(join(dir, 'settings.json')))
  await manager.createDatabase(join(dir, 'workspace.db'))
  electron.manager = manager
  registerIpcHandlers()
  databaseSwitchGate.install(ipcRenderer)
  const api = createWindowApi()
  await api.database.viewsReplaced(manager.getSessionId()!)

  const pick = async (filePaths: string[]): Promise<string[]> => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths })
    return unwrapIpcResult(await api.batchImport.selectFiles()) as string[]
  }
  const save = async (run: () => Promise<unknown>): Promise<ExportedWorkbook> => {
    const filePath = join(dir, `${randomUUID()}.xlsx`)
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath })
    unwrapIpcResult((await run()) as never)
    return readWorkbook(readFileSync(filePath))
  }

  return {
    api,
    importFile: async (filePath, caseName) => {
      const [picked] = await pick([filePath])
      return unwrapIpcResult(
        await api.import.start(picked, caseName, { genomeBuild: 'GRCh38' })
      ) as never
    },
    batchImport: async (filePaths, strategy) =>
      unwrapIpcResult(
        await api.batchImport.start(
          await pick(filePaths),
          strategy,
          undefined,
          randomUUID(),
          'GRCh38'
        )
      ),
    exportCase: (caseId, filters) =>
      save(() => api.export.variants(caseId, filters, `case ${caseId}`)),
    exportCohort: (params) => save(() => api.export.cohort(params)),
    close: async () => {
      await manager.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** The browser's event stream, without a socket: what the server publishes arrives as JSON. */
async function stubEventSource(): Promise<{ restore: () => void }> {
  const { WebEventHub } = await import('../../src/web/server/events')
  const streams = new Set<EventTarget>()
  // The client listens there for the network and the tab to come back.
  if (typeof window === 'undefined') {
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', new EventTarget())
  }
  vi.stubGlobal(
    'EventSource',
    class extends EventTarget {
      constructor() {
        super()
        streams.add(this)
      }
      close(): void {
        streams.delete(this)
      }
    }
  )
  const { publish } = WebEventHub.prototype
  const spy = vi.spyOn(WebEventHub.prototype, 'publish')
  spy.mockImplementation(function (this: InstanceType<typeof WebEventHub>, userId, type, payload) {
    publish.call(this, userId, type, payload)
    const data = JSON.stringify(payload)
    for (const stream of streams) stream.dispatchEvent(new MessageEvent(type, { data }))
  })
  return { restore: () => spy.mockRestore() }
}

export async function startWeb(): Promise<AppBackend> {
  await bundleWorkers({ 'postgres-import-worker.js': 'src/main/workers/postgres-import-worker.ts' })
  const uploads = mkdtempSync(join(tmpdir(), 'varlens-web-uploads-'))
  if (process.resourcesPath === undefined) {
    Object.defineProperty(process, 'resourcesPath', { value: uploads, configurable: true })
  }
  vi.stubEnv('VARLENS_WEB_UPLOAD_DIR', uploads)
  vi.stubEnv('VARLENS_LOG_LEVEL', 'silent')
  const driver = await startWebDriver()
  const headers = { ...SAME_ORIGIN_HEADERS, cookie: driver.cookie }

  // The browser's fetch: same request, same response body, no socket.
  vi.stubGlobal('fetch', async (url: string, init: { method: 'POST'; body: string }) => {
    const { statusCode, body } = await driver.app.inject({
      method: init.method,
      url,
      headers: { ...headers, 'content-type': 'application/json' },
      payload: init.body
    })
    return new Response(body, { status: statusCode })
  })
  const eventStream = await stubEventSource()
  const { createApi } = await import('../../src/web/client/api')
  const api = createApi()
  unwrapIpcResult(await api.system.getCapabilities())

  const upload = async (filePath: string): Promise<string> => {
    const response = await driver.app.inject({
      method: 'POST',
      url: '/api/import/upload',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-varlens-file-name': basename(filePath)
      },
      payload: readFileSync(filePath)
    })
    if (response.statusCode !== 200) throw new Error(response.body)
    return (response.json() as { ref: string }).ref
  }
  const download = async (request: Record<string, unknown>): Promise<ExportedWorkbook> => {
    const prepared = await driver.api('export', 'prepareDownload', { format: 'xlsx', ...request })
    if (prepared.statusCode !== 200) throw new Error(prepared.body)
    const { downloadPath } = prepared.json() as { downloadPath: string }
    const file = await driver.app.inject({ method: 'GET', url: `/api/${downloadPath}`, headers })
    if (file.statusCode !== 200) throw new Error(file.body)
    return readWorkbook(file.rawPayload)
  }

  return {
    api,
    importFile: async (filePath, caseName) =>
      unwrapIpcResult(
        await api.import.start(await upload(filePath), caseName, { genomeBuild: 'GRCh38' })
      ) as never,
    batchImport: async (filePaths, strategy) => {
      const refs: string[] = []
      for (const filePath of filePaths) refs.push(await upload(filePath))
      return unwrapIpcResult(
        await api.batchImport.start(refs, strategy, undefined, randomUUID(), 'GRCh38')
      )
    },
    exportCase: (caseId, filters) =>
      download({ kind: 'variants', caseId, caseName: `case ${caseId}`, filters }),
    exportCohort: (params) => download({ kind: 'cohort', params }),
    close: async () => {
      await driver.close()
      eventStream.restore()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      rmSync(uploads, { recursive: true, force: true })
    }
  }
}

/** A gene burden run of the case ids, as the panel sends it. */
export async function runBurden(
  { api }: AppBackend,
  groupA: number[],
  groupB: number[],
  filters: Record<string, unknown>
): Promise<AssociationResults> {
  return unwrapIpcResult(
    await api.cohort.runAssociation({
      groupA_ids: groupA,
      groupB_ids: groupB,
      primary_test: 'fisher',
      weight_scheme: 'uniform',
      covariates: [],
      filters,
      max_threads: 1
    })
  ) as AssociationResults
}

export const RUN_POSTGRES = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const POSTGRES_ONLY = RUN_POSTGRES && process.env.VARLENS_POSTGRES_ONLY === '1'

/** Row label and starter of each backend, for `describe.each`. */
export const APP_BACKENDS: Array<[name: string, start: () => Promise<AppBackend>]> = [
  ...(POSTGRES_ONLY
    ? []
    : ([['desktop on SQLite', startDesktop]] as Array<[string, () => Promise<AppBackend>]>)),
  ...(RUN_POSTGRES
    ? ([['web on PostgreSQL', startWeb]] as Array<[string, () => Promise<AppBackend>]>)
    : [])
]
