import { createInterface } from 'node:readline'
import { parser } from 'stream-json'
import { compose, type Readable } from 'node:stream'
import { ImportFileError } from '../ipc/errors'
import { createJsonArrayStream, jsonVariantPaths } from './json-array-stream'
import { canHoldSeveralSamples } from './json-samples'
import type { FileFormat, FormatInfo } from './types'
import { createCappedLineStream, createDecompressedStream } from './stream-utils'

const MAX_FORMAT_DETECTION_TOP_LEVEL_KEYS = 4_096
const MAX_FORMAT_DETECTION_TOP_LEVEL_KEY_BYTES = 1024 * 1024
const MAX_FORMAT_DETECTION_KEY_BYTES = 16 * 1024
const MAX_FORMAT_DETECTION_TOKENS = 250_000
const MAX_FORMAT_DETECTION_DEPTH = 64

const NO_KEYS_MESSAGE = 'Could not detect file format: no top-level keys found'
const UNKNOWN_CONTENT_MESSAGE =
  'Could not detect file format: the file is empty, or it is neither JSON nor a VCF ' +
  '(whose first line is ##fileformat=VCFv4.x)'

interface JsonToken {
  name?: string
  value?: unknown
}

export class FormatDetectionLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FormatDetectionLimitError'
  }
}

/**
 * Check if a file is a VCF file by reading the first line.
 * VCF files start with "##fileformat=VCFv4"
 */
async function isVcfFile(filePath: string): Promise<boolean> {
  const { stream } = await createCappedLineStream(filePath)
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    let settled = false

    const settle = (result: boolean, error?: Error): void => {
      if (settled) return
      settled = true
      rl.close()
      stream.destroy()
      if (error !== undefined) reject(error)
      else resolve(result)
    }

    rl.on('line', (line: string) => {
      settle(line.startsWith('##fileformat=VCFv'))
    })
    rl.on('close', () => settle(false))
    rl.on('error', (error) => settle(false, error))
    stream.on('error', (error) => settle(false, error))
  })
}

/**
 * Detect the file format by examining file content.
 *
 * Returns format type and the relevant case key:
 * - VCF: .vcf or .vcf.gz files starting with ##fileformat=VCFv
 * - Columnar: first top-level key is the case ID
 * - Object: has 'metadata' and 'samples' keys, extracts first sample ID
 * - Simple: has 'variants' key at top level
 *
 * @param sample the sample to import from a JSON file with several (default: the first)
 */
export async function detectFormat(filePath: string, sample?: string): Promise<FormatInfo> {
  const detected = await detectFileFormat(filePath)
  if (sample === undefined || !canHoldSeveralSamples(detected)) return detected
  return { ...detected, caseKey: sample, sampleChosen: true }
}

async function detectFileFormat(filePath: string): Promise<FormatInfo> {
  // Check for VCF first (before JSON detection)
  const ext = filePath.toLowerCase()
  if (ext.endsWith('.vcf') || ext.endsWith('.vcf.gz')) {
    const isVcf = await isVcfFile(filePath)
    if (isVcf) {
      return { format: 'vcf', caseKey: '' }
    }
  }

  // Also check files without VCF extension but with VCF magic line
  if (!ext.endsWith('.json') && !ext.endsWith('.json.gz')) {
    const isVcf = await isVcfFile(filePath)
    if (isVcf) {
      return { format: 'vcf', caseKey: '' }
    }
  }
  const source = await createDecompressedStream(filePath)
  return new Promise((resolve, reject) => {
    const stream = compose(
      source,
      parser.asStream({ packKeys: false, packStrings: false, packNumbers: false })
    )

    let firstTopLevelKey = ''
    let topLevelKeyCount = 0
    let topLevelKeyBytes = 0
    let hasVariants = false
    let hasMetadata = false
    let hasSamples = false
    let hasData = false
    let hasHeader = false
    let depth = 0
    let resolved = false
    let tokenCount = 0
    const keyReader = new BoundedJsonKeyReader()

    const cleanup = (): void => {
      stream.destroy()
    }

    const resolveFormat = (format: FileFormat, caseKey: string): void => {
      if (resolved) return
      resolved = true
      cleanup()
      resolve({ format, caseKey })
    }

    const resolveUnwrapped = (): void => {
      if (resolved) return
      resolved = true
      cleanup()
      resolve({ format: 'columnar', caseKey: '', wrapped: false })
    }

    const resolveObjectFormat = (): void => {
      if (resolved) return
      resolved = true
      cleanup()
      extractFirstSampleId(filePath)
        .then((sampleId) => resolve({ format: 'object', caseKey: sampleId }))
        .catch(reject)
    }

    const rejectFormat = (error: Error): void => {
      if (resolved) return
      resolved = true
      cleanup()
      reject(error)
    }

    let pendingDataKey = false
    // `{ "<case>": { "header": [...], "data": [...] } }`, recognised by the arrays
    // of the case object; the header alone can exceed the token budget.
    let topLevelKey = ''
    let caseArrays = new Set<string>()
    let pendingCaseKey: string | null = null
    let wrappedCase: string | null = null

    const processTopLevelKey = (key: string): void => {
      topLevelKeyCount += 1
      topLevelKeyBytes += Buffer.byteLength(key, 'utf8')
      if (
        topLevelKeyCount > MAX_FORMAT_DETECTION_TOP_LEVEL_KEYS ||
        topLevelKeyBytes > MAX_FORMAT_DETECTION_TOP_LEVEL_KEY_BYTES
      ) {
        throw new FormatDetectionLimitError(
          'JSON format detection exceeded its top-level keys budget'
        )
      }
      if (topLevelKeyCount === 1) firstTopLevelKey = key
      topLevelKey = key
      caseArrays = new Set()
      hasVariants ||= key === 'variants'
      hasMetadata ||= key === 'metadata'
      hasSamples ||= key === 'samples'
      hasData ||= key === 'data'
      hasHeader ||= key === 'header'

      if (hasVariants) {
        resolveFormat('simple', 'variants')
        return
      }
      if (hasMetadata && hasSamples) {
        resolveObjectFormat()
        return
      }
      if (hasData && hasHeader) {
        resolveUnwrapped()
        return
      }
      if (firstTopLevelKey === 'data' && topLevelKeyCount === 1) pendingDataKey = true
    }

    /** A case object's `header` or `data` array began: with both, the format is known. */
    const processCaseArray = (key: string): void => {
      if (topLevelKey === 'metadata' || topLevelKey === 'samples') return
      caseArrays.add(key)
      wrappedCase ??= topLevelKey
      if (caseArrays.size === 2) resolveFormat('columnar', topLevelKey)
    }

    /**
     * The budget ran out before the format was certain: what has been seen
     * decides, because the rest of a file this large is its variants.
     */
    const resolveAtLimit = (): void => {
      if (hasSamples) resolveObjectFormat()
      else if (wrappedCase !== null) resolveFormat('columnar', wrappedCase)
      else if (hasHeader) resolveUnwrapped()
      else {
        rejectFormat(new FormatDetectionLimitError('JSON format detection token budget exceeded'))
      }
    }

    stream.on('data', (data: JsonToken) => {
      if (resolved) return

      tokenCount += 1
      if (tokenCount > MAX_FORMAT_DETECTION_TOKENS) {
        resolveAtLimit()
        return
      }

      // Track depth
      if (data.name === 'startObject' || data.name === 'startArray') {
        depth++
        if (depth > MAX_FORMAT_DETECTION_DEPTH) {
          rejectFormat(new FormatDetectionLimitError('JSON format detection depth budget exceeded'))
          return
        }
      } else if (data.name === 'endObject' || data.name === 'endArray') {
        depth--
      }

      // Early resolve: if 'data' was the first key, check if its value is an
      // array (unwrapped columnar) vs object (wrapped columnar with case ID "data").
      // This avoids parsing through the entire data array (200MB+) to find 'header'.
      if (pendingDataKey && depth === 2) {
        pendingDataKey = false
        if (data.name === 'startArray') {
          resolveUnwrapped()
          return
        }
        // startObject means wrapped columnar — fall through to normal detection
      }
      if (pendingCaseKey !== null) {
        if (data.name === 'startArray') processCaseArray(pendingCaseKey)
        pendingCaseKey = null
        if (resolved) return
      }

      try {
        const key = keyReader.consume(data, depth)
        if (key?.depth === 1) processTopLevelKey(key.value)
        else if (key?.depth === 2 && (key.value === 'header' || key.value === 'data')) {
          pendingCaseKey = key.value
        }
      } catch (error) {
        rejectFormat(error as Error)
      }
    })

    stream.on('end', () => {
      if (resolved) return

      if (topLevelKeyCount === 0) {
        rejectFormat(
          new ImportFileError(tokenCount === 0 ? UNKNOWN_CONTENT_MESSAGE : NO_KEYS_MESSAGE)
        )
        return
      }

      if (hasVariants) {
        resolveFormat('simple', 'variants')
      } else if (hasMetadata || hasSamples) {
        resolveObjectFormat()
      } else if (hasData && hasHeader) {
        resolveUnwrapped()
      } else {
        resolveFormat('columnar', wrappedCase ?? firstTopLevelKey)
      }
    })

    stream.on('error', (error) => {
      // The parser fails on the first character of anything that is not JSON.
      const isParserError = tokenCount === 0 && error.name === 'Error' && !('code' in error)
      rejectFormat(isParserError ? new ImportFileError(UNKNOWN_CONTENT_MESSAGE) : error)
    })
  })
}

/**
 * Extract the first sample ID from an object format file.
 */
export async function extractFirstSampleId(filePath: string): Promise<string> {
  const source = await createDecompressedStream(filePath)
  return new Promise((resolve, reject) => {
    const stream = compose(
      source,
      parser.asStream({ packKeys: false, packStrings: false, packNumbers: false })
    )

    let inSamples = false
    let sampleId: string | null = null
    let depth = 0
    let resolved = false
    let tokenCount = 0
    const keyReader = new BoundedJsonKeyReader()

    const cleanup = (): void => {
      stream.destroy()
    }

    stream.on('data', (data: JsonToken) => {
      if (resolved) return

      tokenCount += 1
      if (tokenCount > MAX_FORMAT_DETECTION_TOKENS) {
        resolved = true
        cleanup()
        reject(new FormatDetectionLimitError('JSON sample detection token budget exceeded'))
        return
      }

      if (data.name === 'startObject' || data.name === 'startArray') {
        depth++
        if (depth > MAX_FORMAT_DETECTION_DEPTH) {
          resolved = true
          cleanup()
          reject(new FormatDetectionLimitError('JSON sample detection depth budget exceeded'))
          return
        }
      } else if (data.name === 'endObject' || data.name === 'endArray') {
        depth--
      }

      try {
        const key = keyReader.consume(data, depth)
        if (key?.depth === 1 && key.value === 'samples') inSamples = true
        else if (inSamples && key?.depth === 2 && sampleId === null) {
          sampleId = key.value
          resolved = true
          cleanup()
          resolve(sampleId)
        }
      } catch (error) {
        resolved = true
        cleanup()
        reject(error)
      }
    })

    stream.on('end', () => {
      if (resolved) return
      resolved = true
      cleanup()
      if (sampleId !== null) {
        resolve(sampleId)
      } else {
        reject(new ImportFileError('Could not extract sample ID from object format JSON'))
      }
    })

    stream.on('error', (err: Error) => {
      if (resolved) return
      resolved = true
      cleanup()
      reject(err)
    })
  })
}

class BoundedJsonKeyReader {
  private active = false
  private depth = 0
  private bytes = 0
  private chunks: string[] = []

  consume(token: JsonToken, currentDepth: number): { value: string; depth: number } | null {
    if (token.name === 'startKey') {
      this.active = true
      this.depth = currentDepth
      this.bytes = 0
      this.chunks = []
      return null
    }
    if (this.active && token.name === 'stringChunk') {
      const chunk = String(token.value ?? '')
      this.bytes += Buffer.byteLength(chunk, 'utf8')
      if (this.bytes > MAX_FORMAT_DETECTION_KEY_BYTES) {
        throw new FormatDetectionLimitError(
          `JSON format detection key exceeds ${MAX_FORMAT_DETECTION_KEY_BYTES} bytes`
        )
      }
      this.chunks.push(chunk)
      return null
    }
    if (this.active && token.name === 'endKey') {
      const result = { value: this.chunks.join(''), depth: this.depth }
      this.active = false
      this.chunks = []
      return result
    }
    return null
  }
}

/**
 * Detect file format and create a data stream positioned at the variant/data items.
 *
 * Returns a streamArray() stream emitting { key: number, value: T } objects.
 * The stream does NOT include format mappers — callers pipe through their own
 * ObjectFormatMapper or FieldMapper as needed.
 *
 * Note: This opens two streams (detect + data), not one. The API benefit is
 * consolidation — callers don't need separate detectFormat + pipeline setup.
 * For object format, this saves the third stream that extractFirstSampleId
 * would otherwise open separately.
 */
export async function createDataPipeline(filePath: string): Promise<{
  formatInfo: FormatInfo
  stream: Readable
}> {
  const formatInfo = await detectFormat(filePath)
  const stream = await createJsonArrayStream(filePath, jsonVariantPaths(formatInfo).data)
  return { formatInfo, stream }
}
