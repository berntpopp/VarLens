import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

// Host plumbing only. Build modes, credentials and Git's repository routing are
// intentionally absent; each gate supplies its own fixed overrides.
const HOST_ENV = [
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'SSH_AUTH_SOCK',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  // Location only: where the gate keeps large disposable files (scratch.mjs).
  'VARLENS_CI_SCRATCH_DIR',
  // Output formatting and push tier selection only (no credentials/git routing).
  'VARLENS_COMPACT',
  'VARLENS_PUSH_GATE',
  'AI_AGENT',
  'CLAUDECODE',
  'CODEX',
  'GEMINI_CLI'
]
export function isCompactOutput(source = process.env, stream = process.stdout) {
  if (source.VARLENS_COMPACT === '0') return false
  if (source.VARLENS_COMPACT === '1') return true
  if (source.AI_AGENT || source.CLAUDECODE || source.CODEX || source.GEMINI_CLI) return true
  return !stream?.isTTY
}
export function tailLines(text, maxLines = 100) {
  if (!text) return ''
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  return lines.slice(-maxLines).join('\n')
}
export function gateEnvironment(source = process.env, overrides = {}) {
  return {
    ...Object.fromEntries(
      HOST_ENV.filter((key) => source[key] !== undefined).map((key) => [key, source[key]])
    ),
    CI: '1',
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    NO_COLOR: '1',
    NPM_CONFIG_AUDIT: 'false',
    NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_LOGLEVEL: 'error',
    ...overrides
  }
}
/**
 * Abort on termination signals for as long as cleanup may still run. The
 * listeners stay installed after the first signal: `make` forwards SIGTERM to
 * a child that the terminating cgroup has already signalled, and a process
 * without a handler would die before removing its disposable resources.
 */
export function signalAbort(signals = process) {
  const controller = new AbortController()
  const names = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const abort = () => controller.abort(new Error('Preflight aborted by signal'))
  for (const name of names) signals.on(name, abort)
  return {
    signal: controller.signal,
    dispose: () => names.forEach((name) => signals.removeListener(name, abort))
  }
}
export function git(args, { cwd = process.cwd(), env = process.env } = {}) {
  return execFileSync('git', args, {
    cwd,
    env: gateEnvironment(env),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024
  }).trimEnd()
}
export function runCommand(
  command,
  args = [],
  { cwd = process.cwd(), env = gateEnvironment(), signal, quiet = false, logFile } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Preflight aborted'))
    const executable =
      process.platform === 'win32' && ['npm', 'npx'].includes(command) ? `${command}.cmd` : command
    const child = spawn(executable, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let combined = ''
    let timer
    const collect = (stream, chunk) => {
      const value = chunk.toString()
      if (stream === 'stdout') stdout = (stdout + value).slice(-1024 * 1024)
      else stderr = (stderr + value).slice(-1024 * 1024)
      combined = (combined + value).slice(-1024 * 1024)
      if (!quiet) process[stream].write(value)
      if (logFile) appendFileSync(logFile, value)
    }
    child.stdout.on('data', (data) => collect('stdout', data))
    child.stderr.on('data', (data) => collect('stderr', data))
    const terminate = (force = false) => {
      if (!child.pid) return
      try {
        if (process.platform === 'win32') {
          if (force) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
          else child.kill('SIGTERM')
        } else process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM')
      } catch (error) {
        if (error.code !== 'ESRCH') reject(error)
      }
    }
    const abort = () => {
      terminate()
      timer = setTimeout(() => terminate(true), 3000)
      timer.unref()
    }
    signal?.addEventListener('abort', abort, { once: true })
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    child.on('error', (error) => {
      cleanup()
      reject(error)
    })
    child.on('close', (code, killed) => {
      // The leader can exit before descendants which ignore SIGTERM. Finish
      // killing its process group before clearing the escalation timer.
      if (signal?.aborted) terminate(true)
      cleanup()
      if (signal?.aborted) reject(new Error('Preflight aborted'))
      else if (code !== 0) {
        const error = new Error(`${command} failed (${killed ?? code})`)
        if (quiet) {
          const tail = tailLines(combined, 100)
          error.output = tail
          error.stderr = tail ? `${tail}\n` : ''
        }
        if (logFile) error.logFile = logFile
        reject(error)
      } else resolve({ stdout, stderr, code })
    })
  })
}
