import { existsSync } from 'node:fs'
import { join } from 'node:path'

const FULL_SUITE_PATTERNS = [
  /^src\/shared\//,
  /^src\/preload\//,
  /^src\/main\/database\/migrations\//,
  /^src\/main\/storage\/postgres\/migrations\//,
  /^vitest\.config\./,
  /^tests\/setup\.ts$/,
  /^package(?:-lock)?\.json$/
]

const NON_TESTABLE_DOC_PATTERNS = [
  /^\.planning\/.*\.(?:md|txt)$/,
  /^docs\//,
  /^(?:README|CHANGELOG|LICENSE|CONTRIBUTING)(?:(?:\.md|\.txt)|[-_][A-Za-z0-9._-]+)?$/,
  /^(?:AGENTS|CLAUDE)\.md$/,
  /\.md$/
]

const TRACEABLE_CODE_PATTERN = /^(?:src|tests)\/.*\.(?:[cm]?[jt]sx?|vue)$/
const NO_TESTS_FOUND_PATTERN = /No (?:affected )?test files found/i

const FULL_DESKTOP_TEST_ARGS = [
  '--no-install',
  'vitest',
  'run',
  '--project',
  'main',
  '--project',
  'renderer'
]

export function isNonTestableDoc(path) {
  return NON_TESTABLE_DOC_PATTERNS.some((pattern) => pattern.test(path))
}

export function planAffectedTests({ cwd = process.cwd(), changedPaths, selection } = {}) {
  if (selection?.full) return { mode: 'full', reason: 'full lane selected' }
  if (!Array.isArray(changedPaths) || changedPaths.length === 0)
    return { mode: 'full', reason: 'no changed paths resolved' }

  const deleted = changedPaths.find((path) => !existsSync(join(cwd, path)))
  if (deleted) return { mode: 'full', reason: `${deleted} was deleted` }

  const sensitive = changedPaths.find((path) =>
    FULL_SUITE_PATTERNS.some((pattern) => pattern.test(path))
  )
  if (sensitive) return { mode: 'full', reason: `${sensitive} requires full suite` }

  const codeFiles = changedPaths.filter((path) => !isNonTestableDoc(path))
  if (codeFiles.length === 0) return { mode: 'skip', reason: 'only prose/docs changed', files: [] }

  const untraceable = codeFiles.find((path) => !TRACEABLE_CODE_PATTERN.test(path))
  if (untraceable)
    return { mode: 'full', reason: `${untraceable} is not traceable by vitest related` }

  return { mode: 'related', files: [...new Set(codeFiles)] }
}

export async function runAffectedTests({
  cwd = process.cwd(),
  base,
  changedPaths,
  selection,
  execute
}) {
  const plan = planAffectedTests({ cwd, base, changedPaths, selection })
  if (plan.mode === 'skip') return plan
  if (plan.mode === 'full') {
    await execute('npx', FULL_DESKTOP_TEST_ARGS)
    return plan
  }
  const result = await execute('npx', [
    '--no-install',
    'vitest',
    'related',
    '--run',
    '--project',
    'main',
    '--project',
    'renderer',
    ...plan.files
  ])
  const output = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`
  if (NO_TESTS_FOUND_PATTERN.test(output)) {
    await execute('npx', FULL_DESKTOP_TEST_ARGS)
    return { mode: 'full', reason: 'vitest related matched no tests; fell back to full suite' }
  }
  return plan
}
