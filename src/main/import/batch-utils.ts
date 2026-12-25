import { basename } from 'path'
import type { CaseRepository } from '../database/CaseRepository'
import {
  deriveCaseName,
  legacyCaseName,
  resolveCaseName,
  sampleFileLabel
} from '../../shared/utils/case-name'
import type {
  BatchSampleChoice,
  DuplicateCheckItem,
  JsonSample
} from '../../shared/types/batch-import'
import { ImportFileError, InvalidParametersError } from '../ipc/errors'
import { detectFormat } from './format-detection'
import { listJsonSamples } from './json-samples'
import { parseVcfHeader } from './vcf/vcf-header-parser'

export type { DuplicateCheckItem }

type FileInspection = Required<Pick<DuplicateCheckItem, 'build'>> &
  Pick<DuplicateCheckItem, 'samples' | 'samplesProblem' | 'samplesUnchecked'>

const NO_BUILD: FileInspection = { build: { suggested: null, confidence: 'none' } }

/** The genome build a VCF's header suggests, or the samples of a JSON file with several. */
export async function inspectBatchFile(
  readablePath: string,
  deadline?: number
): Promise<FileInspection> {
  try {
    const formatInfo = await detectFormat(readablePath)
    if (formatInfo.format !== 'vcf') {
      const names = await listJsonSamples(readablePath, formatInfo, deadline)
      return names === null
        ? { ...NO_BUILD, samplesUnchecked: true }
        : { ...NO_BUILD, ...severalSamples(names) }
    }
    const { suggested, confidence } = (await parseVcfHeader(readablePath)).header.buildDetection
    return { build: { suggested, confidence } }
  } catch (error) {
    // The import would take the first sample and leave the others out.
    if (error instanceof ImportFileError) return { ...NO_BUILD, samplesProblem: error.message }
    // An unreadable file fails in the import itself, with its own error.
    return NO_BUILD
  }
}

/** Nothing for the usual file with one sample: it is imported as a whole, named after the file. */
function severalSamples(names: readonly string[]): { samples?: JsonSample[] } {
  if (names.length < 2) return {}
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  return {
    samples: [...counts].map(([name, count]) => (count > 1 ? { name, repeated: true } : { name }))
  }
}

/**
 * Attach each file's build and samples; `readablePaths` is in the order of `files`.
 * Files are read for their samples for at most `scanMs` in all; builds are in the
 * header and always read.
 */
export async function inspectBatchFiles(
  files: DuplicateCheckItem[],
  readablePaths: readonly string[],
  scanMs = Infinity
): Promise<DuplicateCheckItem[]> {
  const deadline = Date.now() + scanMs
  // One file at a time: a folder can hold thousands of files (open handles, memory).
  const inspected: DuplicateCheckItem[] = []
  for (const [index, file] of files.entries()) {
    inspected.push({ ...file, ...(await inspectBatchFile(readablePaths[index], deadline)) })
  }
  return inspected
}

/** What one entry of a batch adds to its file when it imports one chosen sample. */
export interface ChosenSample {
  sample?: string
  /** The case name chosen for the sample; used exactly as it is. */
  caseName?: string
}

/** One entry per chosen sample; a file without a choice stays one entry. */
export function expandSampleChoices<T extends { inputPath: string; fileName: string }>(
  files: readonly T[],
  choices: readonly BatchSampleChoice[] = []
): Array<T & ChosenSample> {
  const byFile = new Map<string, BatchSampleChoice[]>()
  for (const choice of choices) {
    byFile.set(choice.filePath, [...(byFile.get(choice.filePath) ?? []), choice])
  }
  const entries = files.flatMap((file): Array<T & ChosenSample> => {
    const chosen = byFile.get(file.inputPath)
    byFile.delete(file.inputPath)
    if (chosen === undefined) return [file]
    return chosen.map(({ sample, caseName }) => ({
      ...file,
      fileName: sampleFileLabel(file.fileName, sample),
      sample,
      caseName: caseName.trim()
    }))
  })
  if (byFile.size > 0) {
    throw new InvalidParametersError('batch-import: samples were chosen of a file not in the batch')
  }
  return entries
}

/**
 * Extract file name from path
 */
export function extractFileName(filePath: string): string {
  return basename(filePath) || 'unknown'
}

/**
 * Extract case name from file name (strip extensions and optional user text).
 * The rule itself lives in src/shared/utils/case-name.ts.
 */
export function extractCaseName(fileName: string, stripText?: string): string {
  return deriveCaseName(fileName, stripText)
}

/**
 * The duplicate rule shared by every runtime (desktop SQLite, desktop/web
 * Postgres): a file is a duplicate when its derived case name already exists,
 * or when a case imported before `.vcf` was stripped exists under the legacy
 * name (then `caseName` is that existing name; see {@link resolveCaseName}).
 */
export function buildDuplicateReport(
  files: ReadonlyArray<{ filePath: string; fileName: string }>,
  existingNames: ReadonlySet<string>,
  stripText?: string
): { files: DuplicateCheckItem[]; duplicateCount: number } {
  let duplicateCount = 0
  const report = files.map(({ filePath, fileName }) => {
    const { caseName, isDuplicate } = resolveCaseName(fileName, stripText, (name) =>
      existingNames.has(name)
    )
    if (isDuplicate) duplicateCount++
    return { filePath, fileName, caseName, isDuplicate }
  })
  return { files: report, duplicateCount }
}

/**
 * Check which files have duplicate case names in the database.
 */
export function checkDuplicates(
  db: { cases: Pick<CaseRepository, 'getExistingCaseNames'> },
  filePaths: string[],
  stripText?: string
): { files: DuplicateCheckItem[]; duplicateCount: number } {
  const files = filePaths.map((filePath) => ({ filePath, fileName: extractFileName(filePath) }))
  // Single batched query instead of N individual lookups
  // (legacy names included, so cases imported before `.vcf` was stripped match)
  const candidates = new Set<string>()
  for (const f of files) {
    candidates.add(deriveCaseName(f.fileName, stripText))
    candidates.add(legacyCaseName(f.fileName, stripText))
  }
  const existingNames = db.cases.getExistingCaseNames([...candidates])
  return buildDuplicateReport(files, existingNames, stripText)
}
