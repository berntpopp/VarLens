import type { ImportFieldProfile } from '../config/import-fields.config'
import type { BuildConfidence } from '../genome/genome-build'
import type { ImportDataReport } from './import'

export type DuplicateChoice = 'skip' | 'overwrite'

/** `cancelled`: the import ended before this file, so there is no case of it. */
export type BatchFileStatus =
  'pending' | 'importing' | 'success' | 'failed' | 'skipped' | 'cancelled'

export interface BatchFileDetail extends ImportDataReport {
  filePath: string
  fileName: string
  status: BatchFileStatus
  caseName?: string
  variantCount?: number
  error?: string
}

/** `details` has an entry for every file or sample that was to be imported. */
export interface BatchResult {
  succeeded: number
  failed: number
  skipped: number
  cancelled: boolean
  details: BatchFileDetail[]
}

/** How a run of the import wizard ended, for the message about it. */
export interface BatchImportOutcome {
  totalImported: number
  /** Only for a cancelled run: the files or samples without a case. */
  notImported?: number
  /** The wizard is closed and shows its summary when it is opened. */
  unseen?: boolean
}

export interface DuplicateCheckItem {
  filePath: string
  fileName: string
  caseName: string
  isDuplicate: boolean
  /** The header's genome build (when requested): `none` for JSON and unreadable files. */
  build?: { suggested: string | null; confidence: BuildConfidence }
  /** The samples of a JSON file with several (when requested), in file order. */
  samples?: JsonSample[]
  /** Why the samples of the file cannot be listed: it is left out of the import. */
  samplesProblem?: string
  /** Not read to its end in time: it may hold more samples than the first. */
  samplesUnchecked?: boolean
}

/** One sample of a JSON file; a `repeated` name stands for several and cannot be imported. */
export interface JsonSample {
  name: string
  repeated?: boolean
}

export interface DuplicateCheckResult {
  files: DuplicateCheckItem[]
  duplicateCount: number
}

/** One sample to import from a JSON file with several, and the case it becomes. */
export interface BatchSampleChoice {
  filePath: string
  sample: string
  caseName: string
}

export interface BatchImportStartOptions {
  /** Where fields without a column go, for every file (default: keep all). */
  fieldProfile?: ImportFieldProfile
  /** A file named here gives one case per listed sample; any other gives one case. */
  samples?: BatchSampleChoice[]
}
