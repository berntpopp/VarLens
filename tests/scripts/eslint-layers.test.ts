import { ESLint, Linter } from 'eslint'
import { describe, expect, it } from 'vitest'

const eslint = new ESLint()

/** Messages of the import bans that apply to `file` for one import statement. */
async function importErrors(file: string, specifier: string): Promise<string[]> {
  const config = await eslint.calculateConfigForFile(file)
  const rule = config.rules['no-restricted-imports']
  return new Linter()
    .verify(`import '${specifier}'`, [{ rules: { 'no-restricted-imports': rule } }])
    .map(({ message }) => message)
}

describe('process boundaries', () => {
  it.each([
    ['src/renderer/src/a.ts', '../../main/database/x'],
    ['src/renderer/src/a.ts', '../../web/client/x'],
    ['src/renderer/src/a.ts', '../../../src/main/database/x'],
    ['src/renderer/src/a.ts', 'electron'],
    ['src/shared/a.ts', '../main/ipc/errors'],
    ['src/shared/a.ts', '../renderer/src/x'],
    ['src/shared/a.ts', 'electron'],
    ['src/preload/a.ts', '../main/ipc/errors'],
    ['src/main/a.ts', '../renderer/src/x'],
    ['src/main/a.ts', '../web/server/x'],
    ['src/main/ipc/handlers/a-logic.ts', 'electron'],
    ['src/main/ipc/handlers/a-logic.ts', '../../../renderer/src/x'],
    ['src/web/server/a.ts', '../client/api'],
    ['src/web/server/routes/a.ts', '../../../renderer/src/x'],
    ['src/web/client/a.ts', '../server/x'],
    ['src/web/client/a.ts', '../../../src/web/server/x'],
    ['src/web/client/a.ts', '../../main/ipc/errors']
  ])('%s must not import %s', async (file, specifier) => {
    expect(await importErrors(file, specifier)).toHaveLength(1)
  })

  it.each([
    ['src/renderer/src/a.ts', '../../shared/types/api'],
    ['src/preload/a.ts', 'electron'],
    ['src/main/a.ts', 'electron-log/main'],
    ['src/main/workers/a.ts', './export-renderer'],
    ['src/web/server/a.ts', '../../main/ipc/errors'],
    ['src/web/client/a.ts', '../../shared/auth/auth-constants']
  ])('%s may import %s', async (file, specifier) => {
    expect(await importErrors(file, specifier)).toEqual([])
  })
})
