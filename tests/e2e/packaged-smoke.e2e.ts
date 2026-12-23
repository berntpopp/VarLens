import { type Browser, chromium, expect, type Page, test } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gunzipSync } from 'zlib'
import {
  type LaunchPackagedAppResult,
  launchPackagedLinuxApp
} from './helpers/packaged-electron-app'
import { ensureArtifactDir, writeJsonArtifact } from './helpers/perf-artifacts'

// NOTE: Playwright's `_electron.launch({ executablePath })` cannot be used for
// fuse-hardened binaries because it injects `--inspect=0`, which is blocked by
// `EnableNodeCliInspectArguments: false`.  We verify boot by spawning the
// binary directly and waiting for the "IPC handlers registered" log line.
test('packaged Linux binary boots with fuses flipped', async ({}, testInfo) => {
  ensureArtifactDir('packaged-smoke')
  test.setTimeout(60_000)

  let launched: LaunchPackagedAppResult | undefined
  const launchStartedAt = Date.now()

  try {
    launched = await launchPackagedLinuxApp(/IPC handlers registered/, 30_000)

    // The app emitted the ready line — confirm no crash-indicating patterns
    const crashLines = launched.collectedLines.filter((l) =>
      /native module.*mismatch|ERR_MODULE_NOT_FOUND|FATAL|Segmentation fault/i.test(l)
    )
    expect(crashLines, `Crash indicators in output: ${crashLines.join('\n')}`).toHaveLength(0)

    writeJsonArtifact('packaged-smoke/launch-context.json', {
      isolationRoot: launched.isolationRoot,
      executablePath: launched.executablePath,
      elapsedMs: Date.now() - launchStartedAt,
      collectedLines: launched.collectedLines
    })
  } catch (error) {
    writeJsonArtifact('packaged-smoke/failure-context.json', {
      message: error instanceof Error ? error.message : String(error),
      launchElapsedMs: Date.now() - launchStartedAt,
      collectedLines: launched?.collectedLines ?? [],
      testOutputDir: testInfo.outputDir
    })
    throw error
  } finally {
    if (launched !== undefined) {
      await launched.cleanup()
    }
  }
})

const APP_URL = 'app://varlens/index.html'

/** Launches the package and attaches to its page. The fuses block Node's inspector, not Chromium's. */
async function openPackagedPage(
  isolationRoot?: string
): Promise<{ launched: LaunchPackagedAppResult; browser: Browser; window: Page }> {
  const launched = await launchPackagedLinuxApp(
    /DevTools listening on/,
    30_000,
    ['--remote-debugging-port=0'],
    isolationRoot
  )
  try {
    const port = launched.collectedLines.join('\n').match(/ws:\/\/127\.0\.0\.1:(\d+)/)![1]
    const endpoint = `http://127.0.0.1:${port}`
    const pages = async (): Promise<string[]> => {
      const targets = (await (await fetch(`${endpoint}/json/list`)).json()) as { url: string }[]
      return targets.map((target) => target.url)
    }
    // Attaching fails while the page that moves old settings is closing.
    await expect.poll(pages, { timeout: 30_000 }).toEqual([APP_URL])
    const browser = await chromium.connectOverCDP(endpoint)
    const window = browser.contexts()[0].pages()[0]
    await window.waitForSelector('.v-application')
    return { launched, browser, window }
  } catch (error) {
    await launched.cleanup()
    throw error
  }
}

test('packaged renderer cannot read local files', async () => {
  test.setTimeout(60_000)
  const { launched, browser, window } = await openPackagedPage()

  try {
    const read = (url: string) =>
      window.evaluate(
        (target) =>
          fetch(target).then(
            (response) => response.text(),
            (error: unknown) => String(error)
          ),
        url
      )
    expect(await read(APP_URL)).toContain('<!doctype html>')
    expect(await read('file:///etc/hosts')).toBe('TypeError: Failed to fetch')

    // Not only the CSP stands in the way.
    const session = await window.context().newCDPSession(window)
    await session.send('Page.setBypassCSP', { enabled: true })
    await window.reload()
    await window.waitForSelector('.v-application')
    expect(await read('file:///etc/hosts')).toBe('TypeError: Failed to fetch')
  } finally {
    await browser.close()
    await launched.cleanup()
  }
})

// Against the package: only there do file:// pages lose their localStorage.
test('packaged app keeps the settings stored under the file:// origin (#745)', async () => {
  test.setTimeout(120_000)
  const isolationRoot = mkdtempSync(join(tmpdir(), 'varlens-packaged-storage-'))
  const fixture = 'tests/fixtures/file-origin-storage'
  const leveldb = join(isolationRoot, 'user-data', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  for (const name of readdirSync(fixture)) {
    writeFileSync(join(leveldb, name.slice(0, -3)), gunzipSync(readFileSync(join(fixture, name))))
  }

  const isOnDisk = (text: string): boolean =>
    readdirSync(leveldb)
      .filter((name) => name.endsWith('.log'))
      .some((name) => readFileSync(join(leveldb, name)).includes(text))
  /** Starts the app, runs `inPage` and answers with it once Chromium has saved `saved`. */
  const start = async (inPage: () => string[], saved: string): Promise<string[]> => {
    const { launched, browser, window } = await openPackagedPage(isolationRoot)
    try {
      await expect(window.locator('.v-application')).toHaveClass(/v-theme--warmDark/)
      const keys = await window.evaluate(inPage)
      await expect.poll(() => isOnDisk(saved), { timeout: 20_000 }).toBe(true)
      return keys
    } finally {
      await browser.close()
      await launched.cleanup()
    }
  }

  try {
    const marker = join(isolationRoot, 'user-data', 'renderer-storage-migrated')
    const first = await start(() => {
      localStorage.removeItem('latin')
      localStorage.setItem('changed', 'in the first start')
      return Object.keys(localStorage)
    }, 'in the first start')
    expect(first).toContain('filler')
    expect(existsSync(marker)).toBe(false)

    // The next start finds the move on disk; what was removed stays removed.
    const second = await start(() => {
      localStorage.setItem('changed', 'in the second start')
      return Object.keys(localStorage)
    }, 'in the second start')
    expect(second).toContain('filler')
    expect(second).not.toContain('latin')
    expect(existsSync(marker)).toBe(true)
  } finally {
    rmSync(isolationRoot, { recursive: true, force: true })
  }
})
