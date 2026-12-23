import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PERF_FIXTURE_PATH } from './helpers/perf-fixture'
import { launchSeededApp, stubOpenDialog, stubSaveDialog } from './helpers/seeded-app'

const PASSPHRASE = 'synthetic-pass-123'

async function importCase(app: ElectronApplication, page: Page, name: string): Promise<number> {
  await stubOpenDialog(app, PERF_FIXTURE_PATH)
  return page.evaluate(
    async ([file, caseName]) => {
      await window.api.import.selectFile()
      const result = await window.api.import.start(file, caseName, { genomeBuild: 'GRCh38' })
      if (!('caseId' in result)) throw new Error(JSON.stringify(result))
      return result.caseId as number
    },
    [PERF_FIXTURE_PATH, name] as const
  )
}

async function createDatabase(app: ElectronApplication, page: Page, path: string): Promise<void> {
  await stubSaveDialog(app, path)
  await page.evaluate(
    async ([file, passphrase]) => {
      await window.api.database.selectSaveLocation('new.db')
      const first = (await window.api.database.create(file)) as { needsPassphraseSetup?: boolean }
      if (first.needsPassphraseSetup === true) {
        await window.api.database.create(file, undefined, passphrase)
      }
    },
    [path, PASSPHRASE] as const
  )
}

test('a change made while another database opens does not reach that database', async () => {
  test.setTimeout(150_000)
  const dir = mkdtempSync(join(tmpdir(), 'varlens-switch-'))
  const app = await launchSeededApp('database')
  try {
    const page = await app.firstWindow()
    const [pathA, pathB] = [join(dir, 'a.db'), join(dir, 'b.db')]
    await createDatabase(app, page, pathA)
    const idInA = await importCase(app, page, 'alpha')
    await createDatabase(app, page, pathB)
    const idInB = await importCase(app, page, 'beta')
    expect(idInB).toBe(idInA)

    const outcome = await page.evaluate(
      async ([a, b, passphrase, caseId]) => {
        const open = async (path: string): Promise<void> => {
          const result = (await window.api.database.open(path, passphrase)) as { success?: boolean }
          if (result.success !== true) throw new Error(JSON.stringify(result))
        }
        await open(a)
        const category = 'Clinical Note'
        const control = await window.api.caseComments.create(caseId, category, 'before')
        if ('code' in control) throw new Error(JSON.stringify(control))
        let done = false
        const opening = open(b).then(() => (done = true))
        const writes: Promise<boolean>[] = []
        while (!done) {
          writes.push(
            window.api.caseComments.create(caseId, category, 'for alpha').then(
              (answer) => !('code' in answer),
              () => false
            )
          )
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
        await opening
        const saved = (await Promise.all(writes)).filter(Boolean).length
        const inB = (await window.api.caseComments.list(caseId)) as unknown[]
        await open(a)
        const inA = (await window.api.caseComments.list(caseId)) as unknown[]
        return { tried: writes.length, saved, inA: inA.length - 1, inB: inB.length }
      },
      [pathA, pathB, PASSPHRASE, idInA] as const
    )

    expect(outcome.tried).toBeGreaterThan(0)
    expect(outcome.inB).toBe(0)
    expect(outcome.inA).toBe(outcome.saved)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
