/** Changes to files that somebody gave up, and threads that hang, on the side of main. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PassphraseWrap } from '../../../../src/main/database/db-key-passphrase'
import {
  enterTask,
  giveUpChange,
  newChangeGate
} from '../../../../src/main/services/drive/change-gate'
import { DRIVE_FILE_TASKS } from '../../../../src/main/services/drive/drive-file-tasks'
import {
  dropRecoverySidecar,
  onDrive,
  setFileWorkerPathForTesting,
  startOnDrive
} from '../../../../src/main/services/drive/drive-files'

/** A drive that hangs until `<path>.look` is there, and then in the change until `<path>.end`. */
const WORKER = `
const { existsSync, appendFileSync } = require('node:fs')
const { parentPort } = require('node:worker_threads')
const pause = new Int32Array(new SharedArrayBuffer(4))
const until = (file) => { while (!existsSync(file)) Atomics.wait(pause, 0, 0, 5) }
parentPort.on('message', ({ task, args: [path], gate }) => {
  until(path + '.look')
  const mayBegin = Atomics.compareExchange(gate, 0, 0, 1) !== 2
  if (mayBegin) { until(path + '.end'); appendFileSync(path + '.log', task + ' ') }
  parentPort.postMessage({ result: mayBegin })
})`

const WRAP = { saltB64: 'a', ivB64: 'b', ctB64: 'c', tagB64: 'd' } as unknown as PassphraseWrap
const soon = (ms = 50): Promise<void> => new Promise((done) => setTimeout(done, ms))

describe('onDrive', () => {
  let dir: string
  let path: string
  const allow = (step: 'look' | 'end', file = path): void => writeFileSync(`${file}.${step}`, '')
  const log = (): string[] => readdirSync(dir).filter((name) => name.endsWith('.log'))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-drive-files-'))
    path = join(dir, 'a.db')
    writeFileSync(join(dir, 'worker.cjs'), WORKER)
    setFileWorkerPathForTesting(join(dir, 'worker.cjs'))
  })
  afterEach(async () => {
    setFileWorkerPathForTesting(undefined)
    await soon()
    rmSync(dir, { recursive: true, force: true })
  })

  it('does not make a change later that was given up before it began', async () => {
    const deletion = onDrive({ task: 'deleteDatabase', limitMs: 300 }, path)
    await expect(deletion).rejects.toMatchObject({
      userMessage: expect.stringContaining('Check the connection and try again')
    })
    allow('look')
    allow('end')
    await soon(100)
    expect(log()).toEqual([])
  })

  it('says of a change that had begun that it may be finished, and what comes next waits', async () => {
    allow('look')
    const deletion = onDrive({ task: 'deleteDatabase', limitMs: 500 }, path)
    await expect(deletion).rejects.toMatchObject({
      userMessage: expect.stringContaining('may still be finished')
    })
    let hasAnswered = false
    const next = onDrive({ task: 'hasFile' }, path).then(() => (hasAnswered = true))
    await soon(200)
    expect(hasAnswered).toBe(false)
    allow('end')
    await next
  })

  it('removes a recovery file that is written after it was given up', async () => {
    allow('look')
    const { answer, giveUp } = startOnDrive('writeRecoverySidecar', path, WRAP)
    await soon(300)
    giveUp()
    const dropped = dropRecoverySidecar(path)
    allow('end')
    await Promise.all([answer, dropped])
    expect(readFileSync(`${path}.log`, 'utf8')).toBe('writeRecoverySidecar removeRecoverySidecar ')
  })

  it('still asks other folders when many threads hang in one', async () => {
    const hung = Array.from({ length: 16 }, () => onDrive({ task: 'hasFile' }, path))
    await expect(onDrive({ task: 'hasFile' }, path)).rejects.toThrow('does not answer')
    const other = join(tmpdir(), 'varlens-other-drive.db')
    for (const step of ['look', 'end'] as const) allow(step, other)
    try {
      await onDrive({ task: 'hasFile' }, other)
    } finally {
      for (const step of ['look', 'end', 'log']) rmSync(`${other}.${step}`, { force: true })
      allow('look')
      allow('end')
      await Promise.all(hung)
    }
  }, 20_000)
})

describe('a task that nobody waits for any more', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-drive-files-'))
    const gate = newChangeGate()
    giveUpChange(gate)
    enterTask(gate)
  })
  afterEach(() => {
    enterTask(newChangeGate())
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['deleteDatabase', (path: string) => DRIVE_FILE_TASKS.deleteDatabase(path)],
    ['deleteBackup', (path: string) => DRIVE_FILE_TASKS.deleteBackup(path)],
    ['writeTextFile', (path: string) => DRIVE_FILE_TASKS.writeTextFile(path, 'new')],
    ['removeRekeyLeftovers', (path: string) => DRIVE_FILE_TASKS.removeRekeyLeftovers(path)],
    ['writeRecoverySidecar', (path: string) => DRIVE_FILE_TASKS.writeRecoverySidecar(path, WRAP)]
  ])('%s changes nothing', (_name, run) => {
    const path = join(dir, 'a.db')
    const leftover = `${path}.varlens-rekey-old`
    for (const file of [path, leftover]) writeFileSync(file, 'old')
    expect(() => run(path)).toThrow('Nobody waits')
    expect(readdirSync(dir)).toEqual(['a.db', 'a.db.varlens-rekey-old'])
    expect(existsSync(path)).toBe(true)
  })
})
