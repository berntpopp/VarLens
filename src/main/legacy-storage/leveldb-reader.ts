/**
 * Reads the entries of a LevelDB folder that nothing has open: the write-ahead
 * logs and sorted tables its manifest names. Read-only, just enough for Chromium's
 * localStorage (see `file-origin-storage.ts`), and as strict as LevelDB: damaged
 * log records are skipped, a damaged table or manifest is an error. Format:
 * https://github.com/google/leveldb/blob/main/doc/log_format.md, table_format.md
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const LOG_BLOCK_SIZE = 32_768
const LOG_HEADER_SIZE = 7
const BATCH_HEADER_SIZE = 12
const BLOCK_TRAILER_SIZE = 5
const TABLE_FOOTER_SIZE = 48
const TABLE_MAGIC = 0xdb4775248b80fb57n

/** A value, or null where the key was deleted. */
type Visit = (key: Buffer, sequence: bigint, value: Buffer | null) => void

class Cursor {
  constructor(
    readonly bytes: Buffer,
    public offset = 0
  ) {}

  get done(): boolean {
    return this.offset >= this.bytes.length
  }

  take(length: number): Buffer {
    const end = this.offset + length
    if (end > this.bytes.length) throw new Error('LevelDB data ends early')
    const taken = this.bytes.subarray(this.offset, end)
    this.offset = end
    return taken
  }

  varint(): number {
    let result = 0
    for (let factor = 1; ; factor *= 128) {
      const byte = this.take(1)[0]
      result += (byte & 0x7f) * factor
      if (byte < 0x80) return result
    }
  }
}

/** https://github.com/google/snappy/blob/main/format_description.txt */
export function snappyDecompress(compressed: Buffer): Buffer {
  const input = new Cursor(compressed)
  const output = Buffer.alloc(input.varint())
  let written = 0

  while (!input.done) {
    const tag = input.take(1)[0]
    const kind = tag & 3
    if (kind === 0) {
      let length = tag >> 2
      if (length >= 60) {
        const size = length - 59
        length = input.take(size).readUIntLE(0, size)
      }
      written += input.take(length + 1).copy(output, written)
      continue
    }
    const length = kind === 1 ? ((tag >> 2) & 7) + 4 : (tag >> 2) + 1
    const distance =
      kind === 1
        ? ((tag >> 5) << 8) | input.take(1)[0]
        : kind === 2
          ? input.take(2).readUInt16LE()
          : input.take(4).readUInt32LE()
    if (distance === 0 || distance > written) throw new Error('Snappy data is damaged')
    // Byte by byte: a copy may overlap what it writes.
    for (let i = 0; i < length; i++, written++) output[written] = output[written - distance]
  }
  if (written !== output.length) throw new Error('Snappy data is damaged')
  return output
}

function readBatch(record: Buffer, visit: Visit): void {
  let sequence = record.readBigUInt64LE()
  const cursor = new Cursor(record, BATCH_HEADER_SIZE)
  while (!cursor.done) {
    const isPut = cursor.take(1)[0] === 1
    const key = cursor.take(cursor.varint())
    visit(key, sequence++, isPut ? cursor.take(cursor.varint()) : null)
  }
}

const CRC32C_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1
  return crc
})

/** The CRC-32C of `bytes`, masked as LevelDB stores it. */
export function maskedCrc32c(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC32C_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  crc = ~crc
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0
}

function readLog(
  bytes: Buffer,
  onRecord: (record: Buffer) => void,
  onDamage: () => void = () => undefined
): void {
  /** The record being put together; null while skipping the rest of a damaged one. */
  let parts: Buffer[] | null = null
  for (let block = 0; block < bytes.length; block += LOG_BLOCK_SIZE) {
    const end = Math.min(block + LOG_BLOCK_SIZE, bytes.length)
    let offset = block
    while (offset + LOG_HEADER_SIZE <= end) {
      const start = offset + LOG_HEADER_SIZE
      const checksum = bytes.readUInt32LE(offset)
      const type = bytes[offset + 6]
      offset = start + bytes.readUInt16LE(offset + 4)
      // Zeros fill unused space; a record past the end is a write that was cut off.
      if (type === 0 || offset > bytes.length) break
      if (offset > end || maskedCrc32c(bytes.subarray(start - 1, offset)) !== checksum) {
        // The length may be wrong too: go on with the next block.
        onDamage()
        parts = null
        break
      }
      if (type === 1 || type === 2) parts = []
      parts?.push(bytes.subarray(start, offset))
      if (parts !== null && (type === 1 || type === 4)) {
        onRecord(Buffer.concat(parts))
        parts = null
      }
    }
  }
}

interface LiveFiles {
  tables: Set<number>
  /** Logs from this one on are not in a table yet. */
  firstLog: number
  previousLog: number
}

/** The files that hold the current entries. Others are leftovers, perhaps half written. */
function readManifest(dir: string): LiveFiles {
  const live: LiveFiles = { tables: new Set(), firstLog: 0, previousLog: 0 }
  const readEdit = (record: Buffer): void => {
    const edit = new Cursor(record)
    const skipText = (): void => void edit.take(edit.varint())
    while (!edit.done) {
      const tag = edit.varint()
      if (tag === 1) skipText()
      else if (tag === 2) live.firstLog = edit.varint()
      else if (tag === 3 || tag === 4) edit.varint()
      else if (tag === 9) live.previousLog = edit.varint()
      else if (tag >= 5 && tag <= 7) {
        edit.varint() // the level
        if (tag === 5) skipText()
        else if (tag === 6) live.tables.delete(edit.varint())
        else {
          live.tables.add(edit.varint())
          edit.varint() // the file size, then the first and the last key
          skipText()
          skipText()
        }
      } else throw new Error(`Unknown LevelDB manifest entry ${tag}`)
    }
  }
  const name = readFileSync(join(dir, 'CURRENT'), 'utf8').trim()
  readLog(readFileSync(join(dir, name)), readEdit, () => {
    throw new Error('The LevelDB manifest is damaged')
  })
  return live
}

function readBlock(table: Buffer, handle: Cursor): Array<[key: Buffer, value: Buffer]> {
  const start = handle.varint()
  const size = handle.varint()
  const stored = new Cursor(table, start).take(size + BLOCK_TRAILER_SIZE)
  const compression = stored[size]
  if (compression > 1) throw new Error(`Unknown LevelDB compression ${compression}`)
  if (maskedCrc32c(stored.subarray(0, size + 1)) !== stored.readUInt32LE(size + 1)) {
    throw new Error('A LevelDB table is damaged')
  }
  const raw = stored.subarray(0, size)
  const block = compression === 1 ? snappyDecompress(raw) : raw

  const restartCount = block.readUInt32LE(block.length - 4)
  const cursor = new Cursor(block.subarray(0, block.length - 4 * (restartCount + 1)))
  const entries: Array<[Buffer, Buffer]> = []
  let key = Buffer.alloc(0)
  while (!cursor.done) {
    const shared = cursor.varint()
    const unshared = cursor.varint()
    const valueLength = cursor.varint()
    key = Buffer.concat([key.subarray(0, shared), cursor.take(unshared)])
    entries.push([key, cursor.take(valueLength)])
  }
  return entries
}

function readTable(bytes: Buffer, visit: Visit): void {
  const footer = bytes.subarray(-TABLE_FOOTER_SIZE)
  if (footer.readBigUInt64LE(TABLE_FOOTER_SIZE - 8) !== TABLE_MAGIC) {
    throw new Error('Not a LevelDB table')
  }
  const handles = new Cursor(footer)
  handles.varint() // the meta index: its offset
  handles.varint() // and size
  for (const [, handle] of readBlock(bytes, handles)) {
    for (const [internalKey, value] of readBlock(bytes, new Cursor(handle))) {
      const split = internalKey.length - 8
      const trailer = internalKey.readBigUInt64LE(split)
      const isPut = (trailer & 0xffn) === 1n
      visit(internalKey.subarray(0, split), trailer >> 8n, isPut ? value : null)
    }
  }
}

/** The current entries whose key starts with `prefix`, keyed by the rest of the key in hex. */
export function readLevelDb(dir: string, prefix: Buffer): Map<string, Buffer> {
  // Without it there is no database, whatever else lies in the folder.
  if (!existsSync(join(dir, 'CURRENT'))) return new Map()
  const live = readManifest(dir)
  const newest = new Map<string, { sequence: bigint; value: Buffer | null }>()
  const visit: Visit = (key, sequence, value) => {
    if (!key.subarray(0, prefix.length).equals(prefix)) return
    const rest = key.toString('hex', prefix.length)
    const known = newest.get(rest)
    if (known === undefined || sequence > known.sequence) newest.set(rest, { sequence, value })
  }

  for (const name of readdirSync(dir)) {
    const number = parseInt(name, 10)
    if (name.endsWith('.log')) {
      if (number < live.firstLog && number !== live.previousLog) continue
      readLog(readFileSync(join(dir, name)), (record) => readBatch(record, visit))
    } else if (/\.(ldb|sst)$/.test(name) && live.tables.delete(number)) {
      readTable(readFileSync(join(dir, name)), visit)
    }
  }
  if (live.tables.size > 0) throw new Error('A LevelDB table is missing')

  const entries = new Map<string, Buffer>()
  for (const [key, { value }] of newest) if (value !== null) entries.set(key, value)
  return entries
}
