/**
 * Reads a file that the user chose for an import. Its drive may stop answering, and then
 * the system call returns late or never. Nothing here waits in the calling thread, and
 * `abandonSources` (the user cancelled) ends every wait at once with an AbortError; the
 * call itself goes on in the thread pool, and what it brings is dropped.
 */
import type { Stats } from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { unlessAborted } from '../utils/unless-aborted'

/** As `fs.createReadStream` does. */
const CHUNK_BYTES = 64 * 1024
/** The first two bytes of any gzip file. */
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b])

let abandonment = new AbortController()

/** For an import worker, which runs one import: from now on every source fails. */
export const abandonSources = (): void => abandonment.abort()
export const resetSources = (): void => {
  abandonment = new AbortController()
}

/** Whether `error` is what a source fails with because the import was cancelled. */
export const isAbandoned = (error: unknown): boolean =>
  abandonment.signal.aborted && error instanceof Error && error.name === 'AbortError'

const ignore = (): void => undefined

export const sourceStats = (path: string): Promise<Stats> =>
  unlessAborted(abandonment.signal, stat(path))

/** Like `fs.ReadStream`, but destroying it does not wait for a read that hangs. */
export class SourceStream extends Readable {
  bytesRead = 0
  private isReading = false

  constructor(private readonly file: FileHandle) {
    super({ highWaterMark: CHUNK_BYTES, signal: abandonment.signal })
  }

  override _read(): void {
    const chunk = Buffer.allocUnsafeSlow(CHUNK_BYTES)
    this.isReading = true
    this.file.read(chunk, 0, CHUNK_BYTES, null).then(
      ({ bytesRead }) => {
        this.isReading = false
        if (this.destroyed) return
        this.bytesRead += bytesRead
        this.push(bytesRead === 0 ? null : chunk.subarray(0, bytesRead))
      },
      (error: Error) => {
        this.isReading = false
        this.destroy(error)
      }
    )
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    // The file is closed when the last read has returned.
    const closed = this.file.close()
    if (this.isReading) {
      closed.catch(ignore)
      done(error)
    } else {
      closed.then(
        () => done(error),
        (closeError: Error) => done(error ?? closeError)
      )
    }
  }
}

export async function openSource(
  path: string
): Promise<{ stream: SourceStream; isGzipped: boolean }> {
  const file = await unlessAborted(
    abandonment.signal,
    open(path, 'r'),
    (late) => void late.close().catch(ignore)
  )
  try {
    const head = Buffer.alloc(GZIP_MAGIC.length)
    await unlessAborted(abandonment.signal, file.read(head, 0, head.length, 0))
    return { stream: new SourceStream(file), isGzipped: head.equals(GZIP_MAGIC) }
  } catch (error) {
    file.close().catch(ignore)
    throw error
  }
}
