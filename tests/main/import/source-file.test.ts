/**
 * An import must end when the user cancels it, also while its file does not answer. A FIFO
 * that nobody writes to stands for such a file: opening it, or reading on in it, hangs.
 *
 * @vitest-environment node
 */
import { execFileSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  abandonSources,
  isAbandoned,
  resetSources,
  SourceStream,
  openSource
} from '../../../src/main/import/source-file'
import { open } from 'node:fs/promises'

describe.skipIf(process.platform === 'win32')('a source that does not answer', () => {
  let dir: string
  let fifo: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-source-'))
    fifo = join(dir, 'fifo')
    execFileSync('mkfifo', [fifo])
    resetSources()
  })
  afterEach(() => {
    resetSources()
    rmSync(dir, { recursive: true, force: true })
  })

  it('lets go of the open', async () => {
    const opened = openSource(fifo).catch((error: unknown) => error)
    setTimeout(abandonSources, 20)
    expect(isAbandoned(await opened)).toBe(true)
    closeSync(openSync(fifo, 'r+')) // releases the thread
  })

  it('lets go of a read, and closes the file when the read returns', async () => {
    const writer = openSync(fifo, 'r+')
    writeSync(writer, 'one\n')
    const file = await open(fifo, 'r')
    const stream = new SourceStream(file)
    const chunks: string[] = []
    const ended = (async () => {
      for await (const chunk of stream) {
        chunks.push(String(chunk))
        setTimeout(abandonSources, 20)
      }
    })().catch((error: unknown) => error)
    expect(isAbandoned(await ended)).toBe(true)
    expect(chunks).toEqual(['one\n'])

    const closed = file.fd === -1 ? Promise.resolve() : file.close()
    writeSync(writer, 'late\n')
    await closed
    closeSync(writer)
    expect(file.fd).toBe(-1)
  })

  it('refuses every other source of the import from then on', async () => {
    writeFileSync(join(dir, 'file'), 'text')
    abandonSources()
    const refused = await openSource(join(dir, 'file')).catch((error: unknown) => error)
    expect(isAbandoned(refused)).toBe(true)
    resetSources()
    const { stream, isGzipped } = await openSource(join(dir, 'file'))
    expect(isGzipped).toBe(false)
    expect(String(await stream.toArray())).toBe('text')
    expect(stream.bytesRead).toBe(4)
  })
})
