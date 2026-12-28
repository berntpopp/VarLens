import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
// @ts-expect-error Repository CLI modules are tested directly.
import {
  gateEnvironment,
  isCompactOutput,
  runCommand,
  signalAbort
} from '../../scripts/ci/process.mjs'
describe('isolated gate processes', () => {
  it('allowlists host plumbing and strips injected modes, Git routing and credentials', () => {
    const env = gateEnvironment({
      PATH: '/bin',
      HOME: '/tmp',
      VARLENS_COMPACT: '1',
      VARLENS_PUSH_GATE: 'preflight',
      AI_AGENT: '1',
      CLAUDECODE: '1',
      CODEX: '1',
      GEMINI_CLI: '1',
      GIT_DIR: '/wrong',
      GIT_WORK_TREE: '/wrong',
      NODE_OPTIONS: '--require evil',
      VARLENS_WEB: '1',
      VARLENS_PG_URL: 'secret',
      COVERAGE: '0',
      GH_TOKEN: 'secret',
      CSC_KEY_PASSWORD: 'secret',
      RANDOM_SECRET: 'secret'
    })
    expect(env).toMatchObject({
      PATH: '/bin',
      HOME: '/tmp',
      CI: '1',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      NO_COLOR: '1',
      NPM_CONFIG_AUDIT: 'false',
      NPM_CONFIG_FUND: 'false',
      NPM_CONFIG_LOGLEVEL: 'error',
      VARLENS_COMPACT: '1',
      VARLENS_PUSH_GATE: 'preflight',
      AI_AGENT: '1',
      CLAUDECODE: '1',
      CODEX: '1',
      GEMINI_CLI: '1'
    })
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'NODE_OPTIONS',
      'VARLENS_WEB',
      'VARLENS_PG_URL',
      'COVERAGE',
      'GH_TOKEN',
      'CSC_KEY_PASSWORD',
      'RANDOM_SECRET'
    ])
      expect(env).not.toHaveProperty(key)
  })
  it('keeps handling repeated termination signals until cleanup has finished', () => {
    const signals = new EventEmitter()
    const termination = signalAbort(signals)
    expect(termination.signal.aborted).toBe(false)
    signals.emit('SIGTERM')
    expect(termination.signal.aborted).toBe(true)
    expect(String(termination.signal.reason)).toMatch(/aborted by signal/)
    // A process without a listener dies on the second signal, before its
    // finally block removes disposable containers, networks and scratch data.
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) expect(signals.listenerCount(name)).toBe(1)
    signals.emit('SIGTERM')
    signals.emit('SIGINT')
    termination.dispose()
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) expect(signals.listenerCount(name)).toBe(0)
  })
  it('detects compact output mode for agents, non-TTY streams and explicit overrides', () => {
    expect(isCompactOutput({}, { isTTY: true })).toBe(false)
    expect(isCompactOutput({}, { isTTY: false })).toBe(true)
    expect(isCompactOutput({ VARLENS_COMPACT: '1' }, { isTTY: true })).toBe(true)
    expect(isCompactOutput({ VARLENS_COMPACT: '0', AI_AGENT: '1' }, { isTTY: false })).toBe(false)
    for (const flag of ['AI_AGENT', 'CLAUDECODE', 'CODEX', 'GEMINI_CLI']) {
      expect(isCompactOutput({ [flag]: '1' }, { isTTY: true }), flag).toBe(true)
    }
  })
  it('attaches only the last 100 lines on quiet failure while keeping the full log file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'varlens-quiet-fail-'))
    const logFile = join(directory, 'commands.log')
    try {
      const error = await runCommand(
        process.execPath,
        [
          '-e',
          'for (let i = 1; i <= 150; i++) console.log("line-" + i); console.error("err-final"); process.exit(2)'
        ],
        { quiet: true, logFile }
      ).catch((err: Error & { output?: string; logFile?: string }) => err)
      expect(error).toBeInstanceOf(Error)
      const tailLines = (error.output ?? '').split('\n')
      expect(tailLines).toHaveLength(100)
      expect(error.output).not.toContain('line-1\n')
      expect(error.output).toContain('line-150')
      expect(error.output).toContain('err-final')
      expect(error.logFile).toBe(logFile)
      expect(readFileSync(logFile, 'utf8')).toContain('line-1\n')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  it('propagates nonzero exits and terminates aborted children', async () => {
    await expect(
      runCommand(process.execPath, ['-e', 'process.exit(9)'], { quiet: true })
    ).rejects.toThrow(/9/)
    const controller = new AbortController()
    const pending = runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      signal: controller.signal,
      quiet: true
    })
    setTimeout(() => controller.abort(), 50)
    await expect(pending).rejects.toThrow(/abort/i)
  })
  it.skipIf(process.platform === 'win32')(
    'kills a stubborn descendant after its group leader exits',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'varlens-process-group-'))
      const heartbeat = join(directory, 'heartbeat')
      const identity = join(directory, 'pid')
      const controller = new AbortController()
      // Paths travel as argv, never spliced into the evaluated code.
      const descendant = `const fs=require('node:fs');const [identity,heartbeat]=process.argv.slice(1);process.on('SIGTERM',()=>{});fs.writeFileSync(identity,String(process.pid));let count=0;setInterval(()=>fs.writeFileSync(heartbeat,String(++count)),10)`
      const leader = `require('node:child_process').spawn(process.execPath,['-e',...process.argv.slice(1)],{stdio:'ignore'});process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)`
      const pending = runCommand(
        process.execPath,
        ['-e', leader, descendant, identity, heartbeat],
        {
          signal: controller.signal,
          quiet: true
        }
      )
      // Install rejection handling before aborting, without masking the assertion.
      const result = pending.catch((error: Error) => error)
      try {
        const deadline = Date.now() + 5000
        while (!existsSync(heartbeat) && Date.now() < deadline) await delay(10)
        expect(existsSync(heartbeat)).toBe(true)
        controller.abort()
        expect(await result).toMatchObject({ message: 'Preflight aborted' })
        await delay(50)
        const stopped = readFileSync(heartbeat, 'utf8')
        await delay(80)
        expect(readFileSync(heartbeat, 'utf8')).toBe(stopped)
      } finally {
        controller.abort()
        if (existsSync(identity)) {
          try {
            process.kill(Number(readFileSync(identity, 'utf8')), 'SIGKILL')
          } catch {
            /* Already exited. */
          }
        }
        await result
        rmSync(directory, { recursive: true, force: true })
      }
    }
  )
})

it('refuses a live shared lock and recovers a stale same-host owner', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir, hostname } = await import('node:os')
  const { join } = await import('node:path')
  const { acquireLock } = await import('../../scripts/ci/lock.mjs')
  const directory = mkdtempSync(join(tmpdir(), 'varlens-lock-'))
  const path = join(directory, 'lock')
  try {
    const release = acquireLock(path)
    expect(() => acquireLock(path)).toThrow(/already runs/)
    release()
    writeFileSync(path, JSON.stringify({ pid: 2147483647, host: hostname(), startedAt: 'past' }))
    const recovered = acquireLock(path)
    recovered()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
