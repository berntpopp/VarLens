/**
 * JSON import stream assembly, shared by the SQLite and PostgreSQL import
 * workers: decompress -> parse -> pick -> record budget -> streamArray ->
 * format mapper. No database access.
 */
import type { Readable, Transform } from 'node:stream'

import type { DataDictionaries, FormatInfo } from '../import/types'
import { createFieldMapper, type ColumnarHeaderItem } from '../import/transforms/FieldMapper'
import { createObjectFormatMapper } from '../import/transforms/ObjectFormatMapper'
import { resolveColumnIndices } from '../import/config/fieldMapping'
import { createJsonArrayStream, jsonVariantPaths } from '../import/json-array-stream'
import { createJsonRecordBudget, JSON_HEADER_LIMITS } from '../import/json-resource-budget'
import { canHoldSeveralSamples } from '../import/json-samples'
import { ImportFileError } from '../ipc/errors'
import { IMPORT_MESSAGES } from '../../shared/config/import.config'
import { noteOtherSample } from '../import/import-outcome'
import { openConfiguredFastaReader } from '../import/vcf/FastaIndexedReader'
import { FieldProfileResolver } from '../../shared/utils/import-field-profile'

/**
 * Create a readable stream that outputs mapped variant objects.
 * Pipes: decompress → parse → pick → streamArray → format mapper.
 *
 * Output: plain Record<string, unknown> objects (not { key, value } wrappers),
 * because the mapper transforms consume the streamArray wrapper.
 *
 * @param onSkip told about every record dropped for a missing required field
 * @param fields the file's field profile; read its dictionary after the stream ends
 */
export async function createMapperPipeline(
  filePath: string,
  formatInfo: FormatInfo,
  onSkip?: (reason: string) => void,
  fields: FieldProfileResolver = new FieldProfileResolver()
): Promise<Readable> {
  const { onOtherPath, ...guard } = guardSample(formatInfo)
  // The budget already counts each record's bytes; the mapper tags its output
  // with that count so batches can be bounded by size without re-measuring.
  const budget = createJsonRecordBudget({ trackRecordBytes: true, ...guard })
  const paths = jsonVariantPaths(formatInfo)
  const header = paths.header === undefined ? null : await parseHeader(filePath, paths.header)

  // Repeat left-alignment as in the VCF imports, so both store one spelling.
  const reference = openConfiguredFastaReader()
  const referenceLookup =
    reference !== null ? (chr: string) => reference.windowForContig(chr) : null
  const mapper: Transform =
    header === null
      ? createObjectFormatMapper(budget.takeRecordBytes, onSkip, fields, referenceLookup)
      : createFieldMapper(
          header.dictionaries,
          header.columnIndices,
          budget.takeRecordBytes,
          onSkip,
          header.columnCount,
          { header: header.headerItems, fields },
          referenceLookup
        )
  mapper.once('close', () => reference?.close())

  return createJsonArrayStream(filePath, paths.data, {
    budget,
    mapper,
    onOtherPath
  })
}

type JsonPath = ReadonlyArray<string | number | null>

interface SampleGuard {
  onOtherPath?: (path: JsonPath) => void
  onSecondArray?: () => Error
  onMissingArray?: () => Error | null
}

/**
 * One import reads one sample. An object export can hold several samples, a
 * wrapped columnar one several cases: count the others when the user chose none,
 * so the import can say so. Refuse a chosen sample that is not there, and a
 * sample the file names twice, whose two variant lists would become one case.
 */
function guardSample(formatInfo: FormatInfo): SampleGuard {
  if (!canHoldSeveralSamples(formatInfo)) return {}
  const { format, caseKey, sampleChosen } = formatInfo
  let found = false
  /** The sample a path lies in; undefined for one outside of every sample. */
  const sampleOf = (path: JsonPath): JsonPath[number] | undefined => {
    if (format === 'object') return path[0] === 'samples' ? path[1] : undefined
    return path.length === 2 && path[1] === 'data' ? path[0] : undefined
  }
  return {
    onOtherPath: (path) => {
      if (path.length !== 2) return
      const sample = sampleOf(path)
      if (sample === caseKey) found = true
      else if (sampleChosen !== true && typeof sample === 'string') noteOtherSample(caseKey, sample)
    },
    onSecondArray: () => new ImportFileError(IMPORT_MESSAGES.repeatedSample(caseKey)),
    onMissingArray: () =>
      sampleChosen === true && !found
        ? new ImportFileError(IMPORT_MESSAGES.sampleNotFound(caseKey))
        : null
  }
}

/**
 * Parse columnar header to extract data dictionaries and column indices.
 */
export async function parseHeader(
  filePath: string,
  headerPath: readonly string[]
): Promise<{
  dictionaries: DataDictionaries
  columnIndices: ReturnType<typeof resolveColumnIndices>
  columnCount: number | undefined
  headerItems: ColumnarHeaderItem[]
}> {
  return new Promise((resolve, reject) => {
    const dictionaries: DataDictionaries = {
      gene: {},
      impact: {},
      transcript: {},
      hpoSimScore: {},
      moi: {}
    }

    const headerItems: ColumnarHeaderItem[] = []
    const fieldsToExtract = new Set(['Gene', 'Transcript', 'HpoSimScore', 'MoI'])
    let resolved = false

    // Read to the end of the header only: the rows are parsed by the import itself.
    const stream = createJsonArrayStream(filePath, headerPath, {
      budget: createJsonRecordBudget({ limits: JSON_HEADER_LIMITS }),
      once: true
    })

    const cleanup = (): void => {
      stream.destroy()
    }

    stream.on('data', (data: { key: number; value: Record<string, unknown> | null }) => {
      if (resolved) return

      // A `null` column has no name, like any other entry without an `id`.
      const headerItem = data.value ?? {}
      const fieldId = String(headerItem.id ?? '')

      const dataDictionary = headerItem.dataDictionary
      headerItems[data.key] = {
        id: fieldId,
        type: typeof headerItem.type === 'string' ? headerItem.type : undefined,
        label: typeof headerItem.label === 'string' ? headerItem.label : undefined,
        dataDictionary:
          dataDictionary !== null && typeof dataDictionary === 'object'
            ? (dataDictionary as Record<string, unknown>)
            : null
      }

      const hasField: boolean = fieldsToExtract.has(fieldId)
      if (
        hasField &&
        headerItem.dataDictionary !== undefined &&
        headerItem.dataDictionary !== null
      ) {
        const rawDict = headerItem.dataDictionary as Record<string, unknown>

        switch (fieldId) {
          case 'Gene':
            dictionaries.gene = rawDict as Record<string, string>
            break
          case 'Transcript':
            dictionaries.transcript = rawDict as Record<string, string>
            break
          case 'HpoSimScore':
            dictionaries.hpoSimScore = rawDict as Record<string, number>
            break
          case 'MoI':
            for (const [key, value] of Object.entries(rawDict)) {
              const isArray: boolean = Array.isArray(value)
              if (isArray && (value as unknown[]).length > 0) {
                const abbrevs = (value as { abbreviation?: string }[])
                  .map((obj) => obj.abbreviation)
                  .filter(Boolean)
                dictionaries.moi[key] = abbrevs.join(', ')
              } else {
                dictionaries.moi[key] = ''
              }
            }
            break
        }
      }
    })

    stream.on('end', () => {
      if (resolved) return
      resolved = true
      cleanup()
      resolve({
        dictionaries,
        columnIndices: resolveColumnIndices(headerItems),
        // No header means the legacy positional layout, which has no declared width
        columnCount: headerItems.length > 0 ? headerItems.length : undefined,
        headerItems
      })
    })

    stream.on('error', (err: Error) => {
      if (resolved) return
      resolved = true
      cleanup()
      reject(err)
    })
  })
}
