import './thread-pool'
import {
  app,
  autoUpdater,
  dialog,
  shell,
  nativeImage,
  nativeTheme,
  BrowserWindow,
  ipcMain,
  net,
  session
} from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import Database from 'better-sqlite3-multiple-ciphers'
import { registerIpcHandlers } from './ipc'
import {
  initDatabaseManager,
  initDatabaseManagerSafe,
  closeDatabaseManager,
  getDatabaseManager
} from './database'
import { mainLogger } from './services/MainLogger'
import { initAutoUpdater, scheduleUpdateChecks } from './services/AutoUpdater'
import { APP_CONFIG } from '../shared/config'
import { HPO_DATA_CONFIG } from '../shared/config/hpo-data.config'
import { isUrlSafeForExternal } from './utils/url-validation'
import { markMilestone } from './services/MainPerfTrace'
import { isMainWindowNavigationAllowed } from './window-navigation-policy'
import { createContentSecurityPolicyHeaderHandler } from './security/csp-header'
import { installWebContentsSecurityGuards } from './security/web-contents-guard'
import { beginDatabaseStartup, completeDatabaseStartup } from './database/startup-gate'
import { installDesktopAuth } from './auth/desktop-auth'
import { openDefaultDatabaseAfterWindow, startSqliteHousekeeping } from './startup-sequence'
import { triggerStartupRebuildIfNeeded } from './ipc/handlers/cohort'
import { safeEmit } from './ipc/utils/safeEmit'
import { installQuitCleanup, QUIT_CLEANUP_TIMEOUT_MS, type StuckThreads } from './quit-cleanup'
import { isAnyThreadStuck } from './services/drive/stuck-threads'
import { askBeforeClosing, closesForUpdate, mayQuitNow } from './unsaved-question'
import { sweepStaleZipTempDirs } from './import/TempDirectoryManager'
import { cleanupAllZipExtractions } from './ipc/handlers/batch-import-logic'
import { cancelActiveExport } from './ipc/handlers/export-logic'
import { cancelImport } from './ipc/handlers/import-logic'
import { jobRunner } from './services/jobs/runner'
import { desktopApiFetch, setApiFetch } from './services/api/http-fetch'
import { netRequestFetch } from './services/api/net-request-fetch'
import { sanitizeLogMessage } from '../shared/utils/sanitizers'
import { APP_DOCUMENT_URL, registerAppScheme, serveAppScheme } from './security/app-protocol'
import { takeFileOriginStorage } from './legacy-storage/file-origin-storage'

if (process.env.VARLENS_APP_DATA_DIR !== undefined && process.env.VARLENS_APP_DATA_DIR !== '') {
  app.setPath('appData', process.env.VARLENS_APP_DATA_DIR)
}

if (process.env.VARLENS_USER_DATA_DIR !== undefined && process.env.VARLENS_USER_DATA_DIR !== '') {
  app.setPath('userData', process.env.VARLENS_USER_DATA_DIR)
}

const hideE2eWindow = process.env.VARLENS_E2E_HIDE_WINDOW === '1'

if (hideE2eWindow && process.platform === 'darwin') {
  app.dock?.hide()
}

// Disable GPU hardware acceleration when --disable-gpu flag is passed.
// This prevents blank/white windows on Windows systems with outdated or
// incompatible GPU drivers. Users can add this flag to the shortcut target.
if (app.commandLine.hasSwitch('disable-gpu')) {
  app.disableHardwareAcceleration()
}

registerAppScheme()

// Prevent Chromium from permanently disabling WebGL after a GPU process crash.
// Without this, a single GPU glitch on Windows can break the 3D protein viewer
// for the rest of the session.
app.disableDomainBlockingFor3DAPIs()

// Global error handlers — surfaces crashes that would otherwise be silent on Windows
process.on('uncaughtException', (error) => {
  mainLogger.error(`Uncaught exception: ${error.message}`, 'process')
  // Show sanitized error dialog (F-52e: strip credentials/secrets) and do NOT exit
  // for non-fatal errors (e.g., zlib errors from ZIP extraction).
  const safeDetail = sanitizeLogMessage(`${error.name}: ${error.message}`)
  dialog.showErrorBox('VarLens — Unexpected Error', safeDetail)
})

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason)
  mainLogger.error(`Unhandled rejection: ${message}`, 'process')
  dialog.showErrorBox('VarLens — Unhandled Error', sanitizeLogMessage(message))
})

function getAppIcon(): Electron.NativeImage {
  const iconPath = join(
    __dirname,
    process.platform === 'win32' ? '../../resources/icon.ico' : '../../resources/icon.png'
  )
  return nativeImage.createFromPath(iconPath)
}

function createWindow(): BrowserWindow {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: APP_CONFIG.WINDOW_WIDTH,
    height: APP_CONFIG.WINDOW_HEIGHT,
    minWidth: APP_CONFIG.WINDOW_MIN_WIDTH,
    minHeight: APP_CONFIG.WINDOW_MIN_HEIGHT,
    show: false,
    // Follows the OS like the default `system` theme, so a dark OS gets no white flash.
    backgroundColor:
      APP_CONFIG.WINDOW_BACKGROUND[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'],
    title: 'Varlens',
    autoHideMenuBar: true,
    icon: getAppIcon(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      v8CacheOptions: 'bypassHeatCheck'
    }
  })
  const rendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined

  mainWindow.on('ready-to-show', () => {
    if (hideE2eWindow) {
      return
    }

    mainWindow.show()

    // Open DevTools automatically in development
    if (process.env.NODE_ENV === 'development') {
      mainWindow.webContents.openDevTools()
    }
  })

  askBeforeClosing(mainWindow)

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Renderer-added domains (`shell:updateUserDomains`) must never reach
    // this sink — only the built-in allowlist may open a new window/tab.
    if (isUrlSafeForExternal(url, { includeUserDomains: false })) {
      setImmediate(() => shell.openExternal(url))
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = isMainWindowNavigationAllowed(url, rendererUrl)
    if (!allowed) {
      mainLogger.warn(`Blocked in-page navigation to disallowed URL: ${url}`, 'main-window')
      event.preventDefault()
    }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the built renderer for production.
  mainWindow.loadURL(
    rendererUrl !== undefined && rendererUrl !== '' ? rendererUrl : APP_DOCUMENT_URL
  )

  return mainWindow
}

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock()

if (gotTheLock !== true) {
  app.quit()
} else {
  const storeFileOriginStorage = takeFileOriginStorage()

  app.on('second-instance', () => {
    // Someone tried to run a second instance, focus our window instead
    const allWindows = BrowserWindow.getAllWindows()
    if (allWindows.length > 0) {
      const mainWindow = allWindows[0]
      if (mainWindow.isMinimized() === true) mainWindow.restore()
      mainWindow.focus()
    }
  })

  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.
  app.whenReady().then(async () => {
    markMilestone('app-ready')

    // Reference API clients go through Chromium's network stack so the system
    // proxy and PAC apply (#126); net is only usable after app-ready.
    setApiFetch(desktopApiFetch(netRequestFetch(net.request)))

    // HPO similarity data lives in userData; set before any DB worker starts so
    // the shortlist's hpo_resnik scorer finds it in every thread (#600).
    process.env[HPO_DATA_CONFIG.envPath] ||= join(
      app.getPath('userData'),
      HPO_DATA_CONFIG.dbFileName
    )

    // Set app user model id for windows
    electronApp.setAppUserModelId('com.varlens.app')

    // Log startup context for cross-platform debugging
    mainLogger.info(
      `VarLens starting — platform=${process.platform}, arch=${process.arch}, ` +
        `electron=${process.versions.electron}, node=${process.versions.node}, ` +
        `userData=${app.getPath('userData')}`,
      'app'
    )
    mainLogger.info(`Log file: ${mainLogger.getLogFilePath()}`, 'app')

    // Decrypted ZIP extractions a crash left behind; safe under the single-instance lock.
    sweepStaleZipTempDirs()

    // Log GPU feature status for diagnosing 3D viewer / WebGL issues on Windows
    try {
      const gpuStatus = app.getGPUFeatureStatus()
      mainLogger.info(
        `GPU features: webgl=${gpuStatus.webgl}, webgl2=${gpuStatus.webgl2}, ` +
          `gpu_compositing=${gpuStatus.gpu_compositing}`,
        'app'
      )
    } catch (e) {
      mainLogger.warn(
        'Failed to query GPU feature status: ' + (e instanceof Error ? e.message : String(e)),
        'app'
      )
    }

    // Verify better-sqlite3-multiple-ciphers works (in-memory test)
    try {
      const testDb = new Database(':memory:')
      testDb.exec('CREATE TABLE test (id INTEGER PRIMARY KEY)')
      testDb.close()
      mainLogger.info('better-sqlite3-multiple-ciphers initialized successfully', 'database')
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes('NODE_MODULE_VERSION')) {
        mainLogger.error(
          'better-sqlite3-multiple-ciphers native module version mismatch.\n' +
            'The native module was compiled for a different Node.js version.\n' +
            'Fix: run "npm run rebuild:electron" to recompile for Electron.\n' +
            `Original error: ${message}`,
          'database'
        )
      } else {
        mainLogger.error(
          `Failed to initialize better-sqlite3-multiple-ciphers: ${message}`,
          'database'
        )
      }
      app.quit()
      return
    }

    // Window first, database second (audit 05, M-6): IPC handlers are
    // registered now but every invoke waits on the startup gate until the
    // default database is open, so the renderer can paint its loading state
    // while schema checks / migrations / key derivation run.
    // The admin config file decides the auth mode before any channel answers
    // (#295); without the file nothing is installed and nothing changes.
    const desktopAuth = installDesktopAuth()
    beginDatabaseStartup()
    registerIpcHandlers()

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // Suppress the "Insecure Content-Security-Policy" dev warning. It fires
    // because the meta CSP grants 'unsafe-eval', which the bundled
    // pdbe-molstar -> Mol* MP4 export -> h264-mp4-encoder Emscripten chain
    // requires during viewer initialization (see src/renderer/index.html and
    // the PR-G G0 spike). The warning does not appear in packaged builds.
    if (is.dev) {
      process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true'
    }

    serveAppScheme(join(__dirname, '../renderer'))

    // The dev server's documents get the CSP response header here; app://
    // sends it itself. It mirrors the meta CSP in src/renderer/index.html plus
    // frame-ancestors 'none' (a directive meta tags cannot express — it blocks
    // the app document from being framed). Applied to a main frame or subframe:
    // frame-ancestors is enforced on the framed document's response, which
    // Electron classifies as `subFrame`. See src/main/security/csp-header.ts.
    const rendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
    if (rendererUrl !== undefined && rendererUrl !== '') {
      const { origin } = new URL(rendererUrl)
      session.defaultSession.webRequest.onHeadersReceived(
        createContentSecurityPolicyHeaderHandler((url) => new URL(url).origin === origin)
      )
    }

    // F-21: Fail-closed browser permission handlers (deny camera, mic, geolocation,
    // notifications, etc.; only clipboard-sanitized-write is needed by the UI).
    const isAllowedPermission = (permission: string): boolean =>
      permission === 'clipboard-sanitized-write'
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(isAllowedPermission(permission))
    })
    session.defaultSession.setPermissionCheckHandler((_webContents, permission) =>
      isAllowedPermission(permission)
    )

    // Global defense-in-depth for every webContents: apply the same navigation
    // policy as the main window and harden <webview> guest preferences. The
    // policy is injected so its implementation remains owned by
    // window-navigation-policy.ts (and can be tightened independently).
    installWebContentsSecurityGuards((url) => isMainWindowNavigationAllowed(url, rendererUrl))

    await storeFileOriginStorage()

    // Create window after security handlers are registered
    const mainWindow = createWindow()
    markMilestone('window-created')

    ipcMain.once('perf:interactive', () => {
      markMilestone('renderer-interactive')
    })

    await openDefaultDatabaseAfterWindow(mainWindow, {
      openDefault: async () => {
        // With the desktop sign-in the data opens only after sign-in.
        if (desktopAuth !== undefined) desktopAuth.startWithoutData()
        else await initDatabaseManager()
      },
      // A corrupted/locked default DB must not keep the app from starting:
      // create the manager without a database; the user can pick or create
      // one from the UI.
      onOpenFailed: (error) => {
        const msg = error instanceof Error ? error.message : String(error)
        mainLogger.error(`Failed to open default database: ${msg}`, 'database')
        initDatabaseManagerSafe()
      },
      onSettled: () => {
        getDatabaseManager().onDriveState = (state) => safeEmit('database:driveState', state)
        completeDatabaseStartup()
        markMilestone('database-ready')
      },
      // Best effort, off the main thread: a failure must not undo the open.
      onOpened: () => {
        try {
          startSqliteHousekeeping(getDatabaseManager(), triggerStartupRebuildIfNeeded)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          mainLogger.warn(`Startup housekeeping failed: ${msg}`, 'database')
        }
      }
    })

    // Deferred by 5s to avoid competing with startup data loading and rendering.
    // Under desktop platform sign-in (#295) nothing reaches out before somebody
    // has signed in: the updater then starts after the first sign-in.
    setTimeout(() => {
      const startUpdates = (): void => {
        initAutoUpdater()
        scheduleUpdateChecks()
      }
      if (desktopAuth === undefined) startUpdates()
      else desktopAuth.afterFirstSignIn(startUpdates)
    }, 5000)

    app.on('activate', function () {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // Hold the quit until active workers are cancelled, the database is closed,
  // and decrypted ZIP extractions are removed (in that order so workers don't
  // read deleted temp files).
  const cleanUp = async (): Promise<void> => {
    const activeJobs = jobRunner
      .list()
      .filter((j) => j.status === 'running' || j.status === 'queued')
    cancelImport()
    await Promise.allSettled([
      ...activeJobs.map((j) => jobRunner.cancel(j.id)),
      cancelActiveExport()
    ])
    await jobRunner.waitForIdle(2_500)
    await closeDatabaseManager()
    cleanupAllZipExtractions()
  }
  const stuckThreads: StuckThreads = {
    isAny: isAnyThreadStuck,
    hideWindows: () => BrowserWindow.getAllWindows().forEach((window) => window.hide()),
    endWithoutThem: () => {
      mainLogger.warn('A thread still waits for a drive; ending without it', 'app')
      session.defaultSession.flushStorageData()
      // Electron waits for its threads after this event, for ever.
      app.once('quit', () => process.kill(process.pid, 'SIGKILL'))
    }
  }
  autoUpdater.on('before-quit-for-update', closesForUpdate)
  installQuitCleanup(app, cleanUp, QUIT_CLEANUP_TIMEOUT_MS, stuckThreads, mayQuitNow)

  // Quit when all windows are closed, except on macOS. There, it's common
  // for applications and their menu bar to stay active until the user quits
  // explicitly with Cmd + Q.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })
}
