/**
 * Panels imported from PanelApp or generated from STRING on both backends: an
 * empty panel restricts nothing once activated, so a failed or fruitless
 * import must leave no panel behind.
 */
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseService } from '../../../src/main/database'
import type { GeneReferenceDb } from '../../../src/main/database/GeneReferenceDb'
import {
  generateStringDbForSession,
  importPanelAppForSession
} from '../../../src/main/ipc/handlers/panels-session'
import type { PanelAppClient } from '../../../src/main/services/api/PanelAppClient'
import type { StringDbClient } from '../../../src/main/services/api/StringDbClient'
import { POSTGRES_MIGRATIONS } from '../../../src/main/storage/postgres/migrations/definitions'
import { PostgresMigrationRunner } from '../../../src/main/storage/postgres/migrations/PostgresMigrationRunner'
import { PostgresPanelsRepository } from '../../../src/main/storage/postgres/PostgresPanelsRepository'
import { PostgresWriteExecutor } from '../../../src/main/storage/postgres/PostgresWriteExecutor'
import type { StorageSession } from '../../../src/main/storage/session'
import { executeSqliteWriteTask } from '../../../src/main/storage/sqlite/sqlite-write-dispatch'

const RUN_PG = process.env.VARLENS_RUN_POSTGRES_E2E === '1'
const PG_URL =
  process.env.VARLENS_PG_URL ??
  'postgres://varlens:varlens_dev_password@127.0.0.1:55432/varlens_dev'

interface Backend {
  session: StorageSession
  panelNames(): Promise<string[]>
  close(): Promise<void>
}

/** Both backends refuse to store this gene, as a full disk or lost connection would. */
const UNSAVABLE = 'UNSAVABLE'

function sessionOf(
  write: (task: never) => Promise<unknown>,
  genes: (panelId: number) => unknown
): StorageSession {
  return {
    getWriteExecutor: () => ({ execute: write }),
    getReadExecutor: () => ({
      execute: async (task: { params: [number] }) => genes(task.params[0])
    })
  } as unknown as StorageSession
}

async function sqlite(): Promise<Backend> {
  const service = new DatabaseService(':memory:')
  service.database
    .exec(`CREATE TRIGGER t BEFORE INSERT ON panel_genes WHEN NEW.symbol = '${UNSAVABLE}'
    BEGIN SELECT RAISE(ABORT, 'gene not stored'); END`)
  return {
    session: sessionOf(
      async (task) => executeSqliteWriteTask(service, task),
      (id) => service.panels.getGenes(id)
    ),
    panelNames: async () => service.panels.listPanels().map((panel) => panel.name),
    close: async () => service.close()
  }
}

async function postgres(): Promise<Backend> {
  const schema = `vt_panel_import_${randomBytes(4).toString('hex')}`
  const pool = new Pool({ connectionString: PG_URL, max: 2 })
  await pool.query(`CREATE SCHEMA "${schema}"`)
  await new PostgresMigrationRunner(pool, schema, POSTGRES_MIGRATIONS).migrate()
  await pool.query(
    `ALTER TABLE "${schema}".panel_genes ADD CONSTRAINT t CHECK (symbol <> '${UNSAVABLE}')`
  )
  const panels = new PostgresPanelsRepository(pool, schema)
  const executor = new PostgresWriteExecutor({} as never, {} as never, { panels } as never)
  return {
    session: sessionOf(
      (task) => executor.execute(task),
      (id) => panels.getGenes(id)
    ),
    panelNames: async () => (await panels.listPanels()).map((panel) => panel.name),
    close: async () => {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`)
      await pool.end()
    }
  }
}

const geneRef = {
  validateSymbols: (symbols: string[]) =>
    symbols.map((symbol) =>
      symbol.startsWith('?')
        ? { status: 'unknown' }
        : { status: 'approved', hgncId: `HGNC:${symbol}`, symbol }
    )
} as unknown as GeneReferenceDb

const panelApp = (genes: Array<[symbol: string, confidence: string]>): PanelAppClient =>
  ({
    getPanel: async () => ({
      name: 'Panel',
      version: '1',
      genes: genes.map(([gene_symbol, confidence_level]) => ({
        confidence_level,
        gene_data: { gene_symbol }
      }))
    })
  }) as unknown as PanelAppClient

const network = (...symbols: string[]): StringDbClient =>
  ({
    getInteractionPartners: async () => symbols.map((symbol) => ({ symbol }))
  }) as unknown as StringDbClient

describe.each([
  ['SQLite', sqlite, true],
  ['PostgreSQL', postgres, RUN_PG]
] as const)('panel import on %s', (_name, open, enabled) => {
  describe.skipIf(!enabled)('when enabled', () => {
    let backend: Backend
    beforeAll(async () => {
      backend = await open()
    }, 180_000)
    afterAll(() => backend.close())

    const importPanel = (genes: Array<[string, string]>): Promise<unknown> =>
      importPanelAppForSession(
        backend.session,
        { panelId: 1, region: 'uk', confidenceThreshold: 'green' },
        geneRef,
        panelApp(genes)
      )
    const generate = (seed: string, ...partners: string[]): Promise<unknown> =>
      generateStringDbForSession(
        backend.session,
        { seedGenes: [seed], requiredScore: 700, networkType: 'physical', name: 'Network' },
        geneRef,
        network(...partners)
      )

    it('leaves no panel when its genes cannot be saved', async () => {
      await expect(
        importPanel([
          ['BRCA1', '3'],
          [UNSAVABLE, '3']
        ])
      ).rejects.toThrow()
      await expect(generate('BRCA1', UNSAVABLE)).rejects.toThrow()
      expect(await backend.panelNames()).toEqual([])
    })

    it('refuses an import that would hold no gene, and says why', async () => {
      await expect(importPanel([['BRCA1', '1']])).rejects.toMatchObject({
        userMessage: expect.stringContaining('confidence level')
      })
      await expect(importPanel([['?', '3']])).rejects.toMatchObject({
        userMessage: expect.stringContaining('HGNC gene symbol')
      })
      await expect(generate('?')).rejects.toMatchObject({
        userMessage: expect.stringContaining('HGNC gene symbol')
      })
      expect(await backend.panelNames()).toEqual([])
    })

    it('saves the panel together with its genes', async () => {
      await expect(
        importPanel([
          ['BRCA1', '3'],
          ['TP53', '1']
        ])
      ).resolves.toMatchObject({ genes: [{ hgnc_id: 'HGNC:BRCA1', symbol: 'BRCA1' }] })
      await expect(generate('BRCA1', 'BRCA2')).resolves.toMatchObject({
        genes: [{ symbol: 'BRCA1' }, { symbol: 'BRCA2' }]
      })
      expect(await backend.panelNames()).toEqual(['Network', 'Panel (PanelApp UK)'])
    })
  })
})
