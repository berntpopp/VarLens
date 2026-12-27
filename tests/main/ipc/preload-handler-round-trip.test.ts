/**
 * Preload -> main round trip.
 *
 * The preload and the handlers are written apart and joined only by a channel
 * name and `unknown` arguments, so unit tests on either side can both pass
 * while the call fails (`panels.exportBed` sent three positional arguments to
 * a handler that expects one object). Here the real `createWindowApi()` talks
 * to the real `registerIpcHandlers()` over a fake `ipcRenderer.invoke`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ErrorCode, isIpcError } from '../../../src/shared/types/errors'
import type { WindowAPI } from '../../../src/shared/types/api'
import { WINDOW_API_SAMPLE_ARGS } from '../../shared/types/window-api-sample-args'

type Handler = (event: unknown, ...args: unknown[]) => unknown
type AnyMethod = (...args: unknown[]) => Promise<unknown>

const bridge = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  online: false,
  userData: '',
  manager: null as unknown
}))

vi.mock('electron', () => {
  const canceled = async (): Promise<unknown> => ({ canceled: true, filePaths: [] })
  return {
    app: {
      getPath: () => bridge.userData,
      getAppPath: () => process.cwd(),
      getVersion: () => '0.0.0',
      getName: () => 'varlens',
      isPackaged: false,
      on: () => undefined
    },
    ipcMain: {
      handle: (channel: string, handler: Handler) => bridge.handlers.set(channel, handler),
      on: () => undefined,
      removeHandler: () => undefined
    },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        const handler = bridge.handlers.get(channel)
        if (handler === undefined) throw new Error(`No handler registered for '${channel}'`)
        return handler({ sender: { id: 1 }, senderFrame: { url: 'file:///index.html' } }, ...args)
      },
      on: () => undefined,
      send: () => undefined,
      removeListener: () => undefined
    },
    webUtils: { getPathForFile: () => '' },
    BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
    dialog: { showOpenDialog: canceled, showSaveDialog: vi.fn(canceled) },
    shell: { openExternal: async () => undefined, showItemInFolder: () => undefined },
    net: { isOnline: () => bridge.online },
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

vi.mock('../../../src/main/database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabaseManager: () => bridge.manager,
  getDatabaseService: () => (bridge.manager as { getCurrent: () => unknown }).getCurrent()
}))

import { dialog, ipcRenderer } from 'electron'
import { registerIpcHandlers } from '../../../src/main/ipc'
import { createRepositories } from '../../../src/main/database/createRepositories'
import { DbPool } from '../../../src/main/database/DbPool'
import { dispatchTask } from '../../../src/main/workers/db-worker-dispatch'
import { setApiFetch } from '../../../src/main/services/api/http-fetch'
import { DatabaseManager } from '../../../src/main/services/DatabaseManager'
import { RecentDatabasesService } from '../../../src/main/services/RecentDatabasesService'
import { databaseSwitchGate } from '../../../src/preload/database-switch-gate'
import { createWindowApi } from '../../../src/preload/window-api/create-window-api'

/** Methods the generic test does not call, and why. */
const NOT_CALLED: Record<string, string> = {
  'database.open': 'replaces the database under test',
  'database.cancelSwitch': 'has nothing to stop',
  'database.viewsReplaced': 'names the database for all other calls, see beforeAll',
  'database.create': 'replaces the database under test',
  'database.rekey': 'changes the key of the database under test',
  'database.migrateToEncrypted': 'replaces the database under test',
  'database.postgresProfileOpen': 'needs a stored profile and a server',
  'database.postgresProfileTest': 'connects to a server',
  'referenceServices.setPolicy': 'a web-server setting, refused on desktop',
  'updater.installUpdate': 'quits the app',
  'cases.deleteAll': 'removes the seeded case the other calls use',
  'cases.delete': 'runs in a built worker file',
  'cases.deleteBatch': 'runs in a built worker file',
  'cases.startDelete': 'runs in a built worker file',
  'geneRef.update': 'downloads reference data',
  'hpoData.update': 'downloads reference data'
}

const requested: string[] = []
let manager: DatabaseManager
let api: WindowAPI

/**
 * Refusals that come after the arguments were parsed, so they did arrive: a
 * path the user did not pick, and a worker that exists only in a build.
 */
const ARGUMENTS_ARRIVED =
  /Cannot find module '.*-worker\.js'|is not in the (allowed import paths|database path authority set)|has no successful export authority/

beforeAll(async () => {
  // Set by Electron; the packaged resources do not exist here.
  Object.defineProperty(process, 'resourcesPath', { value: bridge.userData, configurable: true })
  // The read workers are built files; run their tasks here instead.
  vi.spyOn(DbPool.prototype, 'run').mockImplementation(async (task) => {
    const db = manager.getCurrent().database
    return dispatchTask({ db, repos: createRepositories(db), geneRefDb: null }, task) as never
  })
  bridge.userData = mkdtempSync(join(tmpdir(), 'varlens-round-trip-'))
  manager = new DatabaseManager(
    new RecentDatabasesService(join(bridge.userData, 'varlens-settings.json'))
  )
  await manager.createDatabase(join(bridge.userData, 'round-trip.db'))
  bridge.manager = manager
  setApiFetch(async (url) => {
    requested.push(url)
    return new Response('{}', { status: 404 })
  })
  registerIpcHandlers()
  databaseSwitchGate.install(ipcRenderer)
  api = createWindowApi()
  await api.database.viewsReplaced(manager.getSessionId()!)

  const db = manager.getCurrent().database
  db.prepare(
    `INSERT INTO cases (id, name, file_path, file_size, variant_count, created_at, genome_build)
     VALUES (1, 'case', '/data/case.vcf', 1, 1, 0, 'GRCh38')`
  ).run()
  db.prepare(
    `INSERT INTO variants (id, case_id, chr, pos, ref, alt, gene_symbol, transcript)
     VALUES (1, 1, 'chr17', 7676154, 'G', 'C', 'TP53', 'ENST00000269305')`
  ).run()
})

afterAll(async () => {
  setApiFetch(null)
  await manager.close()
  rmSync(bridge.userData, { recursive: true, force: true })
})

beforeEach(() => {
  bridge.online = false
  requested.length = 0
})

const calls = Object.entries(WINDOW_API_SAMPLE_ARGS).flatMap(([domain, entries]) =>
  Object.entries(entries as Record<string, unknown[]>)
    .filter(([method]) => domain !== 'perf' && !/^on[A-Z]/.test(method))
    .map(([method, args]) => ({ name: `${domain}.${method}`, domain, method, args }))
)

describe('preload to handler round trip', () => {
  it.each(calls.filter(({ name }) => !(name in NOT_CALLED)))(
    '$name: the handler accepts what the preload sends',
    async ({ domain, method, args }) => {
      const call = (api as unknown as Record<string, Record<string, AnyMethod>>)[domain][method]
      const result = await call(...args)

      // A sample may hit a legitimate domain error (no such file, offline);
      // it must never be refused as malformed.
      if (isIpcError(result) && !ARGUMENTS_ARRIVED.test(result.message)) {
        expect(result.message).not.toMatch(/Cannot find (module|package)/)
        expect(result.code, result.message).not.toBe(ErrorCode.INVALID_PARAMETERS)
        expect(result.message).not.toMatch(/\binvalid\b/i)
      }
    },
    10_000
  )

  it('exports a panel as BED through the assembled API', async () => {
    const { panels } = manager.getCurrent()
    const panel = panels.createPanel({ name: 'li fraumeni', source: 'manual' })
    panels.setGenes(panel.id, [{ hgncId: 'HGNC:11998', symbol: 'TP53' }])
    const filePath = join(bridge.userData, 'panel.bed')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath })

    const result = await api.panels.exportBed(panel.id, 'GRCh37', 50)

    expect(result).toEqual({ success: true, path: filePath })
    expect(vi.mocked(dialog.showSaveDialog)).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultPath: 'li_fraumeni_GRCh37.bed' })
    )
    // The bundled GRCh37 gene coordinates, 0-based and padded by 50 bases.
    expect(readFileSync(filePath, 'utf-8')).toContain('17\t7565046\t7590906\tTP53')
  })

  it.each([
    ['vep', 'https://grch37.rest.ensembl.org/'],
    ['myvariant', 'assembly=hg19'],
    ['spliceai', 'hg=37']
  ] as const)('%s annotates a GRCh37 variant against GRCh37', async (service, marker) => {
    bridge.online = true

    await api[service].fetch('chr17', 41276045, 'C', 'T', 'GRCh37')

    expect(requested.length).toBeGreaterThan(0)
    expect(requested.filter((url) => !url.includes(marker))).toEqual([])
  })

  it.each([
    [
      'vep',
      [
        {
          input: 'x',
          transcript_consequences: [
            { transcript_id: 'ENST1', consequence_terms: ['missense_variant'], canonical: 1 }
          ]
        }
      ]
    ],
    ['myvariant', { dbnsfp: { revel: { score: 0.9 } } }],
    [
      'spliceai',
      {
        variant: 'x',
        chrom: '17',
        pos: 1,
        ref: 'A',
        alt: 'G',
        scores: [{ DS_AG: '0.1', DS_AL: '0', DS_DG: '0', DS_DL: '0' }]
      }
    ]
  ] as const)(
    '%s answers offline exactly as it answers from the cache online',
    async (service, body) => {
      setApiFetch(async () => new Response(JSON.stringify(body), { status: 200 }))
      const lookup = () => api[service].fetch('chr2', 1234, 'A', 'G', 'GRCh38')
      bridge.online = true
      await expect(lookup()).resolves.toMatchObject({ success: true, cacheInfo: { cached: false } })
      const online = await lookup()

      bridge.online = false
      const offline = await lookup()

      expect(offline).toMatchObject({ success: true, cacheInfo: { cached: true } })
      expect(offline).toEqual(online)
    }
  )
})
