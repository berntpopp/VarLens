const DESKTOP_TEST_ARGS = [
  '--no-install',
  'vitest',
  'run',
  '--project',
  'main',
  '--project',
  'renderer'
]
const PUSH_STAGE_IDS = new Set([
  'setup',
  'format',
  'workflows',
  'secrets',
  'agent-check',
  'quality',
  'node',
  'desktop-build',
  'desktop-tests'
])

// Ordered, explicit gate contract. Hosted-only obligations never receive a local pass.
export const GATE_MANIFEST = [
  { id: 'setup', side: 'both', lane: 'always', action: 'setup' },
  { id: 'format', side: 'both', lane: 'always', command: 'npm', args: ['run', 'format:check'] },
  { id: 'workflows', side: 'both', lane: 'always', action: 'workflows' },
  { id: 'secrets', side: 'both', lane: 'always', action: 'secrets', live: true },
  { id: 'agent-check', side: 'both', lane: 'code', command: 'make', args: ['agent-check'] },
  { id: 'quality', side: 'both', lane: 'code', action: 'quality' },
  { id: 'node', side: 'both', lane: 'code', action: 'node' },
  { id: 'postgres', side: 'local-only', lane: 'web', action: 'postgres' },
  // Worker tests need a fresh emitted bundle while the native addon is still Node ABI.
  {
    id: 'desktop-build',
    side: 'both',
    lane: 'electron',
    command: 'npm',
    args: ['run', 'build'],
    outputs: ['out/main', 'out/preload', 'out/renderer'],
    requiredFiles: ['out/main/db-worker.js'],
    clean: ['out/main', 'out/preload', 'out/renderer']
  },
  {
    id: 'desktop-tests',
    side: 'both',
    lane: 'code',
    command: 'npx',
    args: [...DESKTOP_TEST_ARGS]
  },
  {
    id: 'web-build',
    side: 'both',
    lane: 'web',
    command: 'npm',
    args: ['run', 'build:web'],
    env: { VARLENS_WEB_BASE: '/' },
    outputs: ['out/web'],
    clean: ['out/web']
  },
  { id: 'web-static', side: 'both', lane: 'web', command: 'make', args: ['web-gate-static'] },
  {
    id: 'postgres-tests',
    environment: 'postgres',
    side: 'both',
    lane: 'web',
    command: 'make',
    args: ['web-gate-integration']
  },
  {
    id: 'postgres-storage',
    side: 'both',
    lane: 'web',
    action: 'postgres-storage',
    environment: 'postgres'
  },
  {
    id: 'browser-runtime',
    side: 'both',
    lane: 'web',
    command: 'npx',
    args: ['--no-install', 'playwright', 'install', 'chromium']
  },
  {
    id: 'ui-gates',
    side: 'both',
    lane: 'web',
    command: 'npx',
    args: ['--no-install', 'playwright', 'test', '-c', 'playwright.ui-gates.config.ts'],
    environment: 'postgres'
  },
  { id: 'docker', side: 'both', lane: 'docker', action: 'docker', live: true },
  { id: 'release-contracts', side: 'both', lane: 'code', action: 'release-contracts' },
  { id: 'electron', side: 'both', lane: 'electron', action: 'electron' },
  { id: 'startup', side: 'both', lane: 'electron', action: 'startup' },
  { id: 'core-flows', side: 'both', lane: 'linux-package', action: 'core-flows' },
  { id: 'interactions', side: 'both', lane: 'linux-package', action: 'interactions' },
  {
    id: 'package',
    side: 'both',
    lane: 'code',
    command: 'npx',
    args: ['--no-install', 'electron-builder', '--publish', 'never'],
    outputs: ['release'],
    clean: ['release']
  },
  { id: 'artifacts', side: 'both', lane: 'code', action: 'artifacts' },
  { id: 'packaged-smoke', side: 'both', lane: 'linux-package', action: 'packaged-smoke' },
  { id: 'screenshots', side: 'both', lane: 'capture', action: 'screenshots' },
  {
    id: 'docs',
    side: 'both',
    lane: 'docs',
    action: 'docs',
    outputs: ['.cache/docs-site/.vitepress/dist']
  },
  { id: 'other-platform-installers', side: 'hosted-only', lane: 'code' },
  { id: 'merge-result', side: 'hosted-only', lane: 'code' },
  { id: 'signing-and-publication', side: 'hosted-only', lane: 'code' }
]
function withDesktopTestOptions(stage, withCoverage) {
  if (stage.id !== 'desktop-tests') return stage
  return withCoverage
    ? { ...stage, args: [...DESKTOP_TEST_ARGS, '--coverage'], env: { COVERAGE: '1' } }
    : { ...stage, args: [...DESKTOP_TEST_ARGS] }
}
export function selectStages(
  selection,
  {
    platform = process.platform,
    screenshotsMissing = false,
    tier = 'preflight',
    needsDesktopBuild = true
  } = {}
) {
  if (tier === 'push') {
    const lanes = {
      always: true,
      code: Boolean(selection.code),
      electron: Boolean(selection.code && needsDesktopBuild)
    }
    return GATE_MANIFEST.filter(
      (gate) => gate.side !== 'hosted-only' && PUSH_STAGE_IDS.has(gate.id) && lanes[gate.lane]
    ).map((gate) => withDesktopTestOptions(gate, false))
  }
  const withCoverage = tier === 'full' || selection.full === true
  const capture = selection.docs && (selection.screenshots || screenshotsMissing)
  const lanes = {
    ...selection,
    always: true,
    electron: selection.code || capture,
    capture,
    'linux-package': selection.code && platform === 'linux'
  }
  return GATE_MANIFEST.filter((gate) => gate.side !== 'hosted-only' && lanes[gate.lane]).map(
    (gate) => withDesktopTestOptions(gate, withCoverage)
  )
}
export async function executeStages(stages, executor, { signal, onResult = () => {} } = {}) {
  const results = []
  for (const stage of stages) {
    signal?.throwIfAborted()
    const start = Date.now()
    try {
      await executor(stage)
      signal?.throwIfAborted()
      const result = { id: stage.id, status: 'passed', durationMs: Date.now() - start }
      results.push(result)
      onResult(result)
    } catch (error) {
      onResult({ id: stage.id, status: 'failed', durationMs: Date.now() - start })
      throw error
    }
  }
  return results
}

export function stageEnvironment(stage, base, postgres) {
  if (stage.environment === 'postgres' && !postgres?.VARLENS_PG_URL)
    throw new Error(`Disposable PostgreSQL is required for ${stage.id}`)
  return { ...base, ...(stage.environment === 'postgres' ? postgres : {}), ...stage.env }
}
