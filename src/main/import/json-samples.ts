/**
 * The names of all samples of a JSON export that can hold several: the keys of
 * `samples` (object format), or the cases of a wrapped columnar file. The whole
 * file has to be read, because a sample's variants come before the next name;
 * this scan keeps only the names, whatever the size of the file.
 */
import { createDecompressedStream } from './stream-utils'
import { ImportFileError } from '../ipc/errors'
import { IMPORT_MESSAGES, JSON_SAMPLE_LIMITS } from '../../shared/config/import.config'
import type { FormatInfo } from './types'

const QUOTE = 0x22
const COLON = 0x3a
const BACKSLASH = 0x5c
const OPEN_ARRAY = 0x5b
const CLOSE_ARRAY = 0x5d
const OPEN_OBJECT = 0x7b
const CLOSE_OBJECT = 0x7d
/** White space is this and below. */
const SPACE = 0x20

/** Whether a file of this format can hold more than one sample. */
export function canHoldSeveralSamples({ format, wrapped }: FormatInfo): boolean {
  return format === 'object' || (format === 'columnar' && wrapped !== false)
}

/**
 * Follows a JSON text byte by byte. Only the keys of the first two levels are
 * kept, and only until the next one; the parser of the import reports bad JSON.
 */
class SampleNameScanner {
  readonly names: string[] = []
  private depth = 0
  private inString = false
  private escaped = false
  private afterColon = false
  /** The string being read, or the last one, on the first two levels. */
  private text: Buffer[] = []
  private textBytes = 0
  private topKey = ''
  private secondKey = ''

  constructor(private readonly format: 'object' | 'columnar') {}

  write(chunk: Buffer): void {
    const end = chunk.length
    let i = this.inString ? this.skipString(chunk, 0) : 0
    while (i < end) {
      const byte = chunk[i]
      i += 1
      if (byte === QUOTE) {
        this.text = []
        this.textBytes = 0
        this.inString = true
        i = this.skipString(chunk, i)
        this.afterColon = false
      } else if (byte === COLON) {
        if (this.depth <= 2) this.readKey()
        this.afterColon = true
      } else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) {
        if (byte === OPEN_ARRAY && this.depth === 2) this.enterArray()
        this.afterColon = false
        this.depth += 1
      } else if (byte === CLOSE_ARRAY || byte === CLOSE_OBJECT) {
        this.depth -= 1
      } else if (byte > SPACE) {
        this.afterColon = false
      }
    }
  }

  /** Read on in a string from `start`; the index after its closing quote, or the chunk's end. */
  private skipString(chunk: Buffer, start: number): number {
    const end = chunk.length
    let i = start
    if (this.escaped && i < end) {
      this.escaped = false
      i += 1
    }
    for (; i < end; i++) {
      const byte = chunk[i]
      if (byte === QUOTE) {
        this.inString = false
        this.keep(chunk, start, i)
        return i + 1
      }
      if (byte === BACKSLASH) {
        i += 1
        this.escaped = i === end
      }
    }
    this.keep(chunk, start, end)
    return end
  }

  private keep(chunk: Buffer, start: number, end: number): void {
    if (this.depth > 2 || this.textBytes > JSON_SAMPLE_LIMITS.nameBytes) return
    this.textBytes += end - start
    // A copy: the chunk's memory is reused or large.
    this.text.push(Buffer.from(chunk.subarray(start, end)))
  }

  private readKey(): void {
    if (this.textBytes > JSON_SAMPLE_LIMITS.nameBytes) {
      throw new ImportFileError(IMPORT_MESSAGES.tooManySamples)
    }
    const key = JSON.parse(`"${Buffer.concat(this.text).toString('utf8')}"`) as string
    if (this.depth === 1) {
      this.topKey = key
      this.secondKey = ''
      return
    }
    this.secondKey = key
    if (this.format === 'object' && this.topKey === 'samples') this.add(key)
  }

  /** A case of a columnar file is an object with a `data` array. */
  private enterArray(): void {
    if (
      this.format === 'columnar' &&
      this.afterColon &&
      this.secondKey === 'data' &&
      this.topKey !== 'metadata' &&
      this.topKey !== 'samples'
    ) {
      this.add(this.topKey)
    }
  }

  private add(name: string): void {
    if (this.names.length >= JSON_SAMPLE_LIMITS.count) {
      throw new ImportFileError(IMPORT_MESSAGES.tooManySamples)
    }
    this.names.push(name)
  }
}

/**
 * Every sample name in file order; a name that the file uses twice is listed twice.
 * Null when the end of the file was not reached before `deadline` (a `Date.now()` value).
 */
export async function listJsonSamples(
  filePath: string,
  formatInfo: FormatInfo,
  deadline = Infinity
): Promise<string[] | null> {
  if (!canHoldSeveralSamples(formatInfo)) return []
  if (Date.now() >= deadline) return null
  const scanner = new SampleNameScanner(formatInfo.format === 'object' ? 'object' : 'columnar')
  const stream = await createDecompressedStream(filePath)
  try {
    for await (const chunk of stream) {
      if (Date.now() >= deadline) return null
      scanner.write(chunk as Buffer)
    }
  } finally {
    stream.destroy()
  }
  return scanner.names
}
