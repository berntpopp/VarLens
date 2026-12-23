/** The in-app HPO data update downloads files larger than an API answer may be. */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IpcMain } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHpoDataDomain } from '../../../../src/main/ipc/domains/hpo-data'
import { MAX_API_RESPONSE_BYTES, setApiFetch } from '../../../../src/main/services/api/http-fetch'
import { networkStatus } from '../../../../src/main/services/network/NetworkStatus'
import { HPO_DATA_CONFIG } from '../../../../src/shared/config/hpo-data.config'
import { HPO_DATA_CHANNELS } from '../../../../src/shared/ipc/domains/hpo-data'
import { GENES_TO_PHENOTYPE, HP_JSON, PHENOTYPE_HPOA } from '../../../shared/phenotype/hpo-fixture'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/nonexistent', getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
  net: { isOnline: () => true }
}))

const FILES: Record<string, string> = {
  'hp.json': HP_JSON,
  'phenotype.hpoa': PHENOTYPE_HPOA,
  'genes_to_phenotype.txt': GENES_TO_PHENOTYPE
}
const dir = mkdtempSync(join(tmpdir(), 'hpo-domain-'))

afterEach(() => {
  setApiFetch(null)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

it('installs release files above the API response cap', async () => {
  vi.stubEnv(HPO_DATA_CONFIG.envPath, join(dir, 'hpo.db'))
  vi.spyOn(networkStatus, 'getStatus').mockReturnValue(true)
  setApiFetch(async (url) => {
    if (url === HPO_DATA_CONFIG.latestReleaseUrl) {
      const assets = Object.entries(FILES).map(([name, text]) => ({
        name,
        digest: `sha256:${createHash('sha256').update(text).digest('hex')}`
      }))
      return Response.json({ tag_name: 'v2026-09-01', assets })
    }
    const text = FILES[url.split('/').pop() ?? '']
    if (text === undefined) return new Response(null, { status: 404 })
    // The real files are 21-36 MB.
    const headers = { 'content-length': String(MAX_API_RESPONSE_BYTES + 1) }
    return new Response(text, { headers })
  })
  const handle = vi.fn()
  registerHpoDataDomain({ handle } as unknown as IpcMain)
  const update = handle.mock.calls.find(([channel]) => channel === HPO_DATA_CHANNELS.update)![1]

  expect(await update({})).toMatchObject({ success: true, status: { version: 'v2026-09-01' } })
})
