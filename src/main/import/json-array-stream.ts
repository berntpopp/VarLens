/**
 * The JSON half of every import: decompress -> parse -> pick one array ->
 * record budget -> one object per array element. Shared by format preview,
 * header parsing and the import mappers.
 */
import { compose, type Readable, type Transform } from 'node:stream'
import { pick } from 'stream-json/filters/pick.js'
import { parser } from 'stream-json'
import { streamArray } from 'stream-json/streamers/stream-array.js'
import { ImportFileError } from '../ipc/errors'
import { createJsonRecordBudget, type JsonRecordBudgetTransform } from './json-resource-budget'
import { createDecompressedStream } from './stream-utils'
import type { FormatInfo } from './types'

/**
 * One token per value instead of start/chunk/end/value: about a third of the
 * parse time. The record budget (json-resource-budget.ts) counts whole values,
 * so a string that never ends must be stopped by the parser itself: it holds at
 * most this many characters of one value before it fails.
 */
const MAX_JSON_VALUE_CHARS = 32 * 1024 * 1024
const PARSER_OPTIONS = {
  packValues: true,
  streamValues: false,
  maxPackedLength: MAX_JSON_VALUE_CHARS
} as const

export interface JsonArrayStreamOptions {
  /** Replace the default budget: larger limits, or one whose byte counts the mapper reads. */
  budget?: JsonRecordBudgetTransform
  /** Stop reading the file when the array ends instead of parsing the rest of it. */
  once?: boolean
  /** Told the path of every value outside the array (not of values within it). */
  onOtherPath?: (path: ReadonlyArray<string | number | null>) => void
  mapper?: Transform
}

/** Stream the elements of the array at `path` as `{ key, value }`, or as `mapper` output. */
export async function createJsonArrayStream(
  filePath: string,
  path: readonly string[],
  { budget = createJsonRecordBudget(), once, onOtherPath, mapper }: JsonArrayStreamOptions = {}
): Promise<Readable> {
  const source = await createDecompressedStream(filePath)
  const filter = (stack: ReadonlyArray<string | number | null>): boolean => {
    if (stack.length === path.length && path.every((key, index) => stack[index] === key)) {
      return true
    }
    onOtherPath?.(stack)
    return false
  }
  // In one stage with the parser, `once` ends the parse; as a separate stage it
  // would only drop the tokens of the rest of the file.
  const tokens =
    once === true
      ? pick.withParserAsStream({ filter, once, ...PARSER_OPTIONS })
      : compose(parser.asStream(PARSER_OPTIONS), pick.asStream({ filter }))
  const elements = streamArray.asStream()
  const output = mapper === undefined ? elements : compose(elements, mapper)
  // A consumer that stops early (a cancel) after the file was read to its end
  // aborts these stages when compose no longer listens to them: uncaught, that
  // error would end the worker. Real errors reach the consumer through compose.
  for (const stage of [mapper, output]) stage?.on('error', () => undefined)
  return compose(source, tokens, budget, output)
}

/** Where the variants of a JSON file are, and the header of a columnar one. */
export function jsonVariantPaths(formatInfo: FormatInfo): { data: string[]; header?: string[] } {
  const { format, caseKey } = formatInfo
  switch (format) {
    case 'simple':
      return { data: ['variants'] }
    case 'object':
      return { data: ['samples', caseKey, 'variants'] }
    case 'columnar': {
      const root = formatInfo.wrapped === false ? [] : [caseKey]
      return { data: [...root, 'data'], header: [...root, 'header'] }
    }
    case 'vcf':
      // VCF files are not JSON.
      throw new ImportFileError(
        'VCF files cannot be processed through the JSON data pipeline. Use the VCF import pipeline instead.'
      )
    default:
      throw new ImportFileError(`Unsupported JSON format: ${String(format)}`)
  }
}
