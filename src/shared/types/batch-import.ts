import type { ImportFieldProfile } from '../config/import-fields.config'
import type { BuildConfidence } from '../genome/genome-build'

export type DuplicateChoice = 'skip' | 'overwrite'

export interface DuplicateCheckItem {
  filePath: string
  fileName: string
  caseName: string
  isDuplicate: boolean
  /** The header's genome build (when requested): `none` for JSON and unreadable files. */
  build?: { suggested: string | null; confidence: BuildConfidence }
  /** The samples of a JSON file with several (when requested), in file order. */
  samples?: JsonSample[]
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
