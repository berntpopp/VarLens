import { readFileSync, appendFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { git } from './process.mjs'

const LANES = ['code', 'web', 'docker', 'docs', 'screenshots', 'full']
const BASELINE_JSONS = new Set([
  'scripts/agent-health-baseline.json',
  'scripts/parity-baseline.json',
  'scripts/typecheck-tests-baseline.json'
])
const PROSE_PATTERN =
  /^(?:\.planning\/.*\.(?:md|txt)|(?:README|CHANGELOG|LICENSE|CONTRIBUTING)(?:(?:\.md|\.txt)|[-_][A-Za-z0-9._-]+)?|(?:AGENTS|CLAUDE)\.md)$/
const SHARED_DB_WEB_PATTERNS = [
  /^src\/main\/storage\/postgres\//,
  /^src\/main\/database\//,
  /^src\/main\/import\//,
  /^src\/main\/workers\/postgres-/,
  /^tests\/main\/.*postgres/,
  /^tests\/main\/storage\/[^/]*parity/,
  /^tests\/main\/storage\/(?:list-reads|parallel-saves|app-bad-files)\.test\.ts$/,
  /^tests\/main\/workers\/import-.*\.e2e\.test\.ts$/,
  /^tests\/test-data\//
]
function enable(selection, lanes, reason) {
  for (const lane of lanes) selection[lane] = true
  selection.reasons.push(reason)
}
export function classifyChanges(paths) {
  const selection = Object.fromEntries(LANES.map((lane) => [lane, false]))
  selection.reasons = []
  for (const path of [...new Set(paths)]) {
    if (PROSE_PATTERN.test(path)) {
      selection.reasons.push(`prose: ${path}`)
      continue
    }
    if (/^docs\//.test(path)) {
      enable(selection, ['docs'], `documentation: ${path}`)
      continue
    }
    if (BASELINE_JSONS.has(path)) {
      enable(selection, ['code'], `baseline: ${path}`)
      continue
    }
    if (path === 'tests/e2e/screenshots.e2e.ts') {
      enable(selection, ['code', 'docs', 'screenshots'], `screenshots spec: ${path}`)
      continue
    }
    if (/^(?:src|tests)\/renderer\//.test(path)) {
      enable(selection, ['code', 'web', 'screenshots'], `renderer: ${path}`)
      continue
    }
    if (/^(?:src\/web|tests\/(?:web|web-gate|web-smoke|ui-gates))\//.test(path)) {
      enable(selection, ['code', 'web', 'docker'], `web: ${path}`)
      continue
    }
    if (/^(?:src|tests)\/shared\//.test(path)) {
      enable(selection, ['code', 'web'], `shared: ${path}`)
      continue
    }
    if (SHARED_DB_WEB_PATTERNS.some((pattern) => pattern.test(path))) {
      enable(selection, ['code', 'web', 'docker'], `shared storage/import: ${path}`)
      continue
    }
    if (/^(?:src\/(?:main|preload)|tests)\//.test(path)) {
      enable(selection, ['code'], `desktop: ${path}`)
      continue
    }
    enable(selection, LANES, `full validation: ${path}`)
  }
  return selection
}
export function fullSelection(reason) {
  return { ...Object.fromEntries(LANES.map((lane) => [lane, true])), reasons: [reason] }
}
export function collectChanges({ cwd = process.cwd(), base, head = 'HEAD', workingTree = false }) {
  // --no-renames retains both sides as delete+add, including names with newlines.
  const paths = git(['diff', '--name-only', '-z', '--no-renames', base, head, '--'], { cwd })
    .split('\0')
    .filter(Boolean)
  if (workingTree) {
    paths.push(
      ...git(['diff', '--name-only', '-z', '--no-renames', 'HEAD', '--'], { cwd })
        .split('\0')
        .filter(Boolean)
    )
    paths.push(
      ...git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd })
        .split('\0')
        .filter(Boolean)
    )
  }
  return [...new Set(paths)]
}
export function selectionForEvent(eventName, event, paths, validHistory) {
  if (eventName === 'workflow_dispatch' || event?.ref === 'refs/heads/main')
    return fullSelection('main and manual runs retain full validation')
  if (!validHistory || (eventName === 'push' && (!event.before || /^0+$/.test(event.before))))
    return fullSelection('unknown or non-ancestor comparison history')
  return classifyChanges(paths)
}
export function resolveChanges({
  cwd = process.cwd(),
  base = 'origin/main',
  head = 'HEAD',
  workingTree = false,
  eventName,
  event = {}
} = {}) {
  try {
    let comparison = base
    if (eventName === 'pull_request') comparison = event.pull_request?.base?.sha ?? base
    if (eventName === 'push') {
      comparison = event.before
      if (!comparison || /^0+$/.test(comparison))
        return { selection: fullSelection('new push ref'), base: null, paths: [] }
      git(['merge-base', '--is-ancestor', comparison, head], { cwd })
    }
    const mergeBase = git(['merge-base', comparison, head], { cwd })
    const paths = collectChanges({ cwd, base: mergeBase, head, workingTree })
    return {
      selection: eventName
        ? selectionForEvent(eventName, event, paths, true)
        : classifyChanges(paths),
      base: mergeBase,
      paths
    }
  } catch {
    return {
      selection: fullSelection('comparison base unavailable; all lanes required'),
      base: null,
      paths: []
    }
  }
}
const isMain =
  process.argv[1] &&
  (() => {
    try {
      return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
    } catch {
      return false
    }
  })()
if (isMain) {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      'github-output': { type: 'boolean' },
      'working-tree': { type: 'boolean' }
    }
  })
  const eventName = process.env.GITHUB_EVENT_NAME
  const event = process.env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
    : {}
  const result = resolveChanges({
    base:
      values.base ??
      (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main'),
    head: values.head ?? 'HEAD',
    workingTree: values['working-tree'],
    eventName,
    event
  })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (values['github-output']) {
    if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required')
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      LANES.map((key) => `${key}=${result.selection[key]}\n`).join('')
    )
  }
}
