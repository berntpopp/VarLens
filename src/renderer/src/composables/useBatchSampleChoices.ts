/**
 * Batch review: which samples of a JSON file with several become a case, and
 * under what name. Follows the VCF step: every sample is selected and named
 * after itself until the user changes it. A file with one sample has no rows
 * here and is imported as a whole.
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { BatchSampleChoice, DuplicateCheckItem } from '../../../shared/types/batch-import'
import { MAX_CASE_NAME_LENGTH, sampleCaseName } from '../../../shared/utils/case-name'
import { CASE_NAME_MESSAGES } from '../config/importConfig'
import { logService } from '../services/LogService'
import { formatErrorMessage } from '../../../shared/errors/format-error-message'

/** One sample of a file, as the review shows it. */
export interface BatchSampleRow {
  key: string
  filePath: string
  sample: string
  /** The file uses the name twice: nobody can tell whose variants are whose. */
  repeated: boolean
  selected: boolean
  caseName: string
  isDuplicate: boolean
  error: string | null
}

interface BatchSampleChoicesOptions {
  reviewFiles: Ref<DuplicateCheckItem[]>
  selectedFilePaths: Ref<string[]>
  /** The text removed from every name that the user did not type. */
  stripText: Ref<string>
  listCaseNames: () => Promise<string[]>
}

export interface BatchSampleChoices {
  rows: ComputedRef<BatchSampleRow[]>
  hasSamples: ComputedRef<boolean>
  /** The files without those that are refused. */
  importable: ComputedRef<DuplicateCheckItem[]>
  /** Those imported as one case each. */
  wholeFiles: ComputedRef<DuplicateCheckItem[]>
  /** Cases the import would create or replace. */
  caseCount: ComputedRef<number>
  duplicateCount: ComputedRef<number>
  hasNameErrors: ComputedRef<boolean>
  select: (key: string, selected: boolean) => void
  rename: (key: string, caseName: string) => void
  /** What to send: a file without a selected sample is left out. */
  request: () => { filePaths: string[]; samples?: BatchSampleChoice[] }
}

const keyOf = (filePath: string, sample: string): string => JSON.stringify([filePath, sample])

export function useBatchSampleChoices({
  reviewFiles,
  selectedFilePaths,
  stripText,
  listCaseNames
}: BatchSampleChoicesOptions): BatchSampleChoices {
  const unselected = ref(new Set<string>())
  const typedNames = ref(new Map<string, string>())
  const existingNames = ref(new Set<string>())

  const importable = computed(() => reviewFiles.value.filter((f) => f.samplesProblem === undefined))
  const wholeFiles = computed(() => importable.value.filter((f) => f.samples === undefined))
  const hasSamples = computed(() => wholeFiles.value.length < importable.value.length)

  watch(hasSamples, async (present) => {
    unselected.value = new Set()
    typedNames.value = new Map()
    existingNames.value = new Set()
    if (!present) return
    try {
      existingNames.value = new Set(await listCaseNames())
    } catch (error) {
      // The import checks again; only the hint before it is lost.
      const reason = formatErrorMessage(error, 'unknown error')
      logService.warn(`Could not list the existing cases: ${reason}`, 'ImportWizard')
    }
  })

  const chosen = computed(() =>
    reviewFiles.value.flatMap(({ filePath, samples = [] }) =>
      samples.map(({ name, repeated = false }) => {
        const key = keyOf(filePath, name)
        return {
          key,
          filePath,
          sample: name,
          repeated,
          selected: !repeated && !unselected.value.has(key),
          caseName: (typedNames.value.get(key) ?? sampleCaseName(name, stripText.value)).trim()
        }
      })
    )
  )
  const nameCounts = computed(() => {
    const names = [
      ...wholeFiles.value.map((file) => file.caseName),
      ...chosen.value.flatMap((row) => (row.selected ? [row.caseName] : []))
    ]
    const counts = new Map<string, number>()
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
    return counts
  })
  const nameError = (caseName: string): string | null => {
    if (caseName === '') return CASE_NAME_MESSAGES.REQUIRED
    if (caseName.length > MAX_CASE_NAME_LENGTH) return CASE_NAME_MESSAGES.TOO_LONG
    return (nameCounts.value.get(caseName) ?? 0) > 1 ? CASE_NAME_MESSAGES.REPEATED : null
  }
  const rows = computed((): BatchSampleRow[] =>
    chosen.value.map((row) => ({
      ...row,
      // What was typed, spaces included: the field would fight the user otherwise.
      caseName: typedNames.value.get(row.key) ?? row.caseName,
      isDuplicate: row.selected && existingNames.value.has(row.caseName),
      error: row.selected ? nameError(row.caseName) : null
    }))
  )
  const selectedRows = computed(() => rows.value.filter((row) => row.selected))

  return {
    rows,
    hasSamples,
    importable,
    wholeFiles,
    caseCount: computed(() => wholeFiles.value.length + selectedRows.value.length),
    duplicateCount: computed(
      () => [...wholeFiles.value, ...selectedRows.value].filter((item) => item.isDuplicate).length
    ),
    hasNameErrors: computed(() => selectedRows.value.some((row) => row.error !== null)),
    select: (key, selected) => {
      const next = new Set(unselected.value)
      if (selected) next.delete(key)
      else next.add(key)
      unselected.value = next
    },
    rename: (key, caseName) => {
      typedNames.value = new Map(typedNames.value).set(key, caseName)
    },
    request: () => {
      if (!hasSamples.value) {
        const refused = new Set(reviewFiles.value.map((file) => file.filePath))
        for (const file of importable.value) refused.delete(file.filePath)
        return { filePaths: selectedFilePaths.value.filter((path) => !refused.has(path)) }
      }
      const samples = selectedRows.value.map(({ filePath, sample, caseName }) => ({
        filePath,
        sample,
        caseName: caseName.trim()
      }))
      const used = new Set([...wholeFiles.value, ...samples].map((item) => item.filePath))
      return { filePaths: selectedFilePaths.value.filter((path) => used.has(path)), samples }
    }
  }
}
