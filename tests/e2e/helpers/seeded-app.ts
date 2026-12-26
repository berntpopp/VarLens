import type { ElectronApplication, Page } from '@playwright/test'
import { readdirSync, rmSync } from 'fs'
import { join } from 'path'
import {
  dismissDisclaimerIfPresent,
  launchElectronApp,
  resolveAppPath,
  waitForAppShell
} from './electron-app'
import { createPerfDatabase, importFrozenPerfFixture } from './perf-fixture'

const ENROLLED_DIRECTORIES = ['tests/test-data/vcf', 'tests/fixtures/import']

/**
 * What a spec starts from. `none`: first run, no database open. `database`: an
 * empty encrypted database with every tracked fixture file enrolled for import.
 * `cases`: that database plus the three frozen fixture cases.
 */
export type AppSeed = 'none' | 'database' | 'cases'

export async function stubOpenDialog(app: ElectronApplication, path: string): Promise<void> {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [filePath]
    })) as unknown as typeof dialog.showOpenDialog
  }, path)
}

export async function stubSaveDialog(app: ElectronApplication, path: string): Promise<void> {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => ({
      canceled: false,
      filePath
    })) as unknown as typeof dialog.showSaveDialog
  }, path)
}

async function setDefaultCaseTab(window: Page, tab: 'snv' | 'shortlist'): Promise<void> {
  await window.evaluate((defaultCaseTab) => {
    const key = 'varlens_user_settings_v1'
    const settings = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
    localStorage.setItem(key, JSON.stringify({ ...settings, defaultCaseTab }))
  }, tab)
}

/**
 * Makes `path` importable. Import paths are accepted only after a main-process
 * dialog returned them, so the dialog is stubbed and the real IPC enrolls it.
 */
export async function enrollImportPaths(
  app: ElectronApplication,
  window: Page,
  paths: readonly string[]
): Promise<void> {
  for (const path of paths) {
    await stubOpenDialog(app, path)
    const picked = await window.evaluate(async () => await window.api.import.selectFile())
    if (picked !== path) throw new Error(`enrolling ${path} returned ${JSON.stringify(picked)}`)
  }
}

export function fixturePaths(): string[] {
  return ENROLLED_DIRECTORIES.flatMap((directory) =>
    readdirSync(resolveAppPath(directory))
      .filter((name) => /\.(vcf|vcf\.gz|json|json\.gz)$/.test(name))
      .map((name) => join(resolveAppPath(directory), name))
  )
}

/**
 * Launches the built app in a throwaway profile and seeds it. The profile is
 * deleted when the app closes, so specs share no state with each other or with
 * a developer's own VarLens.
 */
export async function launchSeededApp(
  seed: AppSeed,
  /** Cases open on the variant table, which most specs are about, unless a spec asks otherwise. */
  options: { defaultCaseTab?: 'snv' | 'shortlist' } = {}
): Promise<ElectronApplication> {
  const { app, window, userDataDir, isolationRoot } = await launchElectronApp()
  app.on('close', () => rmSync(isolationRoot, { recursive: true, force: true, maxRetries: 3 }))
  if (seed === 'none') return app

  await waitForAppShell(window)
  await dismissDisclaimerIfPresent(window)
  await createPerfDatabase(app, window, userDataDir)
  await enrollImportPaths(app, window, fixturePaths())
  if (seed === 'cases') await importFrozenPerfFixture(window, app)
  await setDefaultCaseTab(window, options.defaultCaseTab ?? 'snv')
  // The renderer loaded before the database existed; start it from the new state.
  await window.reload()
  await waitForAppShell(window)
  await dismissDisclaimerIfPresent(window)
  return app
}
