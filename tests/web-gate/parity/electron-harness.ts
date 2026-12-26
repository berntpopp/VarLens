import { copyFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join, resolve } from 'node:path'

import {
  dismissDisclaimerIfPresent,
  launchElectronApp,
  waitForAppShell,
  type LaunchElectronAppResult
} from '../../e2e/helpers/electron-app'
import { createPerfDatabase } from '../../e2e/helpers/perf-fixture'

interface SerializableIpcError {
  code: string
  message: string
  userMessage: string
}

function isSerializableIpcError(value: unknown): value is SerializableIpcError {
  return (
    value !== null &&
    typeof value === 'object' &&
    'code' in value &&
    'message' in value &&
    'userMessage' in value
  )
}

export function unwrapIpcResultForParity<T>(value: unknown): T {
  if (isSerializableIpcError(value)) {
    throw new Error(`IPC error [${value.code}]: ${value.message}`)
  }

  if (value !== null && typeof value === 'object' && 'ok' in value) {
    const result = value as { ok: boolean; data?: T; error?: { message?: string } }
    if (!result.ok) throw new Error(`IPC error: ${result.error?.message ?? 'unknown'}`)
    return result.data as T
  }

  return value as T
}

/** The desktop app with an empty SQLite database: a fresh profile has none open. */
export async function launchElectronWithDatabase(): Promise<LaunchElectronAppResult> {
  const session = await launchElectronApp({ hideWindow: true })
  try {
    await waitForAppShell(session.window)
    await dismissDisclaimerIfPresent(session.window)
    await createPerfDatabase(session.app, session.window, session.userDataDir)
    return session
  } catch (error) {
    await session.cleanup()
    throw error
  }
}

export function stageElectronImportFile(
  session: Pick<LaunchElectronAppResult, 'isolationRoot'>,
  sourcePath: string
): string {
  const source = resolve(sourcePath)
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 12)
  const targetDir = join(session.isolationRoot, 'allowed-imports', digest)
  const targetPath = join(targetDir, basename(source))
  mkdirSync(targetDir, { recursive: true })
  copyFileSync(source, targetPath)
  return targetPath
}

export function prepareElectronApiArgs(
  session: Pick<LaunchElectronAppResult, 'isolationRoot'>,
  domain: string,
  method: string,
  args: unknown[]
): unknown[] {
  if (domain === 'import' && method === 'start' && typeof args[0] === 'string') {
    return [stageElectronImportFile(session, args[0]), ...args.slice(1)]
  }

  if (domain === 'import' && method === 'startMultiFile') {
    const files = Array.isArray(args[1])
      ? args[1].map((file) => {
          if (file === null || typeof file !== 'object') return file
          const value = file as Record<string, unknown>
          return typeof value.filePath === 'string'
            ? { ...value, filePath: stageElectronImportFile(session, value.filePath) }
            : value
        })
      : args[1]

    const filters =
      args[3] !== null && typeof args[3] === 'object'
        ? stageElectronImportFilters(session, args[3] as Record<string, unknown>)
        : args[3]

    return [args[0], files, args[2], filters]
  }

  if (domain === 'import' && method === 'vcfPreview' && typeof args[0] === 'string') {
    return [stageElectronImportFile(session, args[0])]
  }

  if (domain === 'import' && method === 'vcfMultiPreview' && Array.isArray(args[0])) {
    return [
      args[0].map((path) =>
        typeof path === 'string' ? stageElectronImportFile(session, path) : path
      )
    ]
  }

  if (
    domain === 'batchImport' &&
    (method === 'extractZip' || method === 'testZipPassword') &&
    typeof args[0] === 'string'
  ) {
    return [stageElectronImportFile(session, args[0]), ...args.slice(1)]
  }

  if (domain === 'regionFiles' && method === 'importBed' && typeof args[1] === 'string') {
    return [args[0], stageElectronImportFile(session, args[1])]
  }

  return args
}

function stageElectronImportFilters(
  session: Pick<LaunchElectronAppResult, 'isolationRoot'>,
  filters: Record<string, unknown>
): Record<string, unknown> {
  return typeof filters.bedFile === 'string'
    ? { ...filters, bedFile: stageElectronImportFile(session, filters.bedFile) }
    : filters
}

interface DialogPick {
  domain: 'import' | 'batchImport'
  select: 'selectFile' | 'selectFiles' | 'selectBedFile' | 'selectZip'
  paths: string[]
}

/** The file dialogs a person goes through before the app gets these arguments. */
export function dialogPicksFor(domain: string, method: string, args: unknown[]): DialogPick[] {
  const strings = (values: unknown[]): string[] =>
    values.filter((value): value is string => typeof value === 'string')
  const picks: DialogPick[] = []

  if (domain === 'import' && (method === 'start' || method === 'vcfPreview')) {
    picks.push({ domain, select: 'selectFile', paths: strings([args[0]]) })
  }
  if (domain === 'import' && method === 'vcfMultiPreview' && Array.isArray(args[0])) {
    picks.push({ domain, select: 'selectFiles', paths: strings(args[0]) })
  }
  if (domain === 'import' && method === 'startMultiFile') {
    const files = Array.isArray(args[1]) ? (args[1] as Array<{ filePath?: unknown } | null>) : []
    const bedFile = (args[3] as { bedFile?: unknown } | null | undefined)?.bedFile
    picks.push({
      domain,
      select: 'selectFiles',
      paths: strings(files.map((file) => file?.filePath))
    })
    picks.push({ domain, select: 'selectBedFile', paths: strings([bedFile]) })
  }
  if (domain === 'batchImport' && (method === 'extractZip' || method === 'testZipPassword')) {
    picks.push({ domain, select: 'selectZip', paths: strings([args[0]]) })
  }
  if (domain === 'regionFiles' && method === 'importBed') {
    picks.push({ domain: 'import', select: 'selectBedFile', paths: strings([args[1]]) })
  }
  return picks.filter((pick) => pick.paths.length > 0)
}

/**
 * The app accepts an import path only after its own file dialog returned it
 * (`src/main/security/import-path-allowlist.ts`). As in the perf E2E, only the
 * dialog is stubbed; the path is enrolled by the `select*` call a person makes.
 */
async function pickThroughDialog(
  session: LaunchElectronAppResult,
  pick: DialogPick
): Promise<void> {
  await session.app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths
    })) as unknown as typeof dialog.showOpenDialog
  }, pick.paths)
  const picked = await callExposedApi(session, pick.domain, pick.select, [])
  if (unwrapIpcResultForParity<unknown>(picked) === null) {
    throw new Error(`${pick.domain}.${pick.select} returned no file`)
  }
}

async function callExposedApi(
  session: LaunchElectronAppResult,
  domain: string,
  method: string,
  args: unknown[]
): Promise<unknown> {
  return await session.window.evaluate(
    async ({ domain: innerDomain, method: innerMethod, args: innerArgs }) => {
      const api = (window as unknown as { api?: Record<string, Record<string, unknown>> }).api
      const fn = api?.[innerDomain]?.[innerMethod]
      if (typeof fn !== 'function') {
        throw new Error(`window.api.${innerDomain}.${innerMethod} is not exposed`)
      }
      return await (fn as (...callArgs: unknown[]) => Promise<unknown>)(...innerArgs)
    },
    { domain, method, args }
  )
}

export async function callElectronApi<T>(
  session: LaunchElectronAppResult,
  domain: string,
  method: string,
  args: unknown[] = []
): Promise<T> {
  const apiDomain = domain === 'batch-import' ? 'batchImport' : domain
  const preparedArgs = prepareElectronApiArgs(session, apiDomain, method, args)
  for (const pick of dialogPicksFor(apiDomain, method, preparedArgs)) {
    await pickThroughDialog(session, pick)
  }
  const raw = await callExposedApi(session, apiDomain, method, preparedArgs)
  return unwrapIpcResultForParity<T>(raw)
}
