import { statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setRecordBytes } from '../import/bounded-batcher'
import { createCappedLineStream } from '../import/stream-utils'
import { detectCaller } from '../import/vcf/caller-detector'
import { DEFAULT_INFO_FIELD_MAPPINGS } from '../import/vcf/info-field-registry'
import {
  passesPostMappingFilters,
  passesPreMappingFilters,
  type ImportFilters
} from '../import/vcf/import-filters'
import {
  noteLostNumber,
  noteOtherVcfSamples,
  noteRowFiltered,
  noteRowRead
} from '../import/import-outcome'
import { mapVcfRecord, seedVcfFields } from '../import/vcf/VcfMapper'
import { openConfiguredFastaReader } from '../import/vcf/FastaIndexedReader'
import { FieldProfileResolver } from '../../shared/utils/import-field-profile'
import { VcfHeaderBudget } from '../import/vcf/vcf-header-limits'
import { assertGenomeBuildMatches, parseVcfHeaderFromLines } from '../import/vcf/vcf-header-parser'
import {
  parseVcfLine,
  resolveVcfSelectedSampleColumn,
  type VcfSelectedSampleColumn
} from '../import/vcf/vcf-line-parser'
import type { VcfHeader, VcfMappedVariant } from '../import/vcf/types'
import type { GeneFiller } from '../import/vcf/gene-fallback'
import { isFatalImportRowError } from '../import/vcf/vcf-resource-limits'

/** Stream mapped VCF variants for the PostgreSQL COPY import path. */
export async function* streamMappedVcfRows(
  filePath: string,
  selectedSample: string,
  filters?: ImportFilters,
  onSkip?: (reason: string) => void,
  /** Set for a file appended to an existing case (files 2..N of a multi-file import). */
  appendedTo?: { genomeBuild: string },
  fields: FieldProfileResolver = new FieldProfileResolver(),
  fillGene: GeneFiller = () => undefined
): AsyncGenerator<VcfMappedVariant, void, void> {
  // createReadStream reports open failures asynchronously; fail before the
  // worker's per-file error boundary can lose ownership of that event.
  statSync(filePath)

  const { stream } = createCappedLineStream(filePath)
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let streamError: Error | null = null
  const captureStreamError = (error: Error): void => {
    streamError ??= error
    lines.close()
  }
  stream.on('error', captureStreamError)

  const headerLines: string[] = []
  const headerBudget = new VcfHeaderBudget()
  let header: VcfHeader | null = null
  let activeSample = ''
  let activeSampleColumn: VcfSelectedSampleColumn | null = null
  let callerName: string | null = null
  const fastaReader = openConfiguredFastaReader()
  const referenceLookup =
    fastaReader !== null ? (chr: string) => fastaReader.windowForContig(chr) : null

  try {
    for await (const line of lines) {
      if (streamError !== null) throw streamError
      if (line.startsWith('#')) {
        headerBudget.add(line)
        headerLines.push(line)
        continue
      }

      if (header === null) {
        header = parseVcfHeaderFromLines(headerLines)
        // Before the first row of the file is yielded, so none of it is inserted.
        assertGenomeBuildMatches(appendedTo?.genomeBuild, header.genomeBuild, filePath)
        activeSampleColumn = resolveVcfSelectedSampleColumn(
          header.samples,
          selectedSample,
          appendedTo !== undefined
        )
        activeSample = activeSampleColumn.name
        noteOtherVcfSamples(activeSample, selectedSample, header.samples)
        seedVcfFields(fields, header, DEFAULT_INFO_FIELD_MAPPINGS)
        const callerInfo = detectCaller(headerLines)
        callerName = callerInfo.name !== 'unknown' ? callerInfo.name : null
      }

      if (line === '') continue // A blank line (usually a trailing one) is no row
      noteRowRead()
      try {
        const record = parseVcfLine(line, header.samples, onSkip, activeSampleColumn ?? undefined)
        if (record === null) continue
        if (!passesPreMappingFilters(record, filters)) {
          noteRowFiltered()
          continue
        }
        const mapped = mapVcfRecord(
          record,
          header,
          activeSample,
          DEFAULT_INFO_FIELD_MAPPINGS,
          callerName,
          fields,
          referenceLookup
        )
        const passing = mapped.filter((variant) => passesPostMappingFilters(variant, filters))
        if (passing.length === 0 && mapped.length > 0) noteRowFiltered()
        for (const variant of passing) {
          fillGene(variant)
          variant._lostNumbers?.forEach(noteLostNumber)
          // Charge every variant split from this line the whole line, so the
          // worker can bound its batches by source bytes.
          setRecordBytes(variant, line.length)
          yield variant
        }
      } catch (error) {
        if (isFatalImportRowError(error)) throw error
        const reason = error instanceof Error ? error.message : String(error)
        // The worker's onSkip counts the row; log here only without one.
        if (onSkip !== undefined) onSkip(reason)
        else console.warn('[postgres-import-worker] Skipping unparseable VCF line:', reason)
      }
    }
    if (streamError !== null) throw streamError
    // A file without rows never reached the header check above.
    if (header === null)
      resolveVcfSelectedSampleColumn(
        parseVcfHeaderFromLines(headerLines).samples,
        selectedSample,
        appendedTo !== undefined
      )
  } finally {
    fastaReader?.close()
    lines.close()
    stream.destroy()
  }
}
