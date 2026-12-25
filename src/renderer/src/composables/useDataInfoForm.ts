/**
 * The edit form of a case's data info. Each field is a draft of its own
 * (`useCommentDraft`): what the user has not changed follows the database, only
 * what the user changed is saved, and a value that somebody else stored
 * meanwhile is not replaced before the user has seen it.
 */
import { computed, ref, watch } from 'vue'
import { useQueryCache } from '@pinia/colada'
import type { CaseDataInfo, CaseDataInfoUpdates } from '../../../shared/types/api'
import { storedValueConflict } from '../../../shared/types/expected-values'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { caseDataInfoQuery } from '../queries/case-data-info'
import { queryApi } from '../queries/gate'
import { openDatabaseCheck } from '../stores/databaseStore'
import { NotSentError } from './annotation-messages'
import { notSaved } from './refused-saves'
import { expectedOf, normalizedComment, useCommentDraft } from './useCommentDraft'
import { useUnsavedEdit } from './useUnsavedEdit'

export const DATA_INFO_LABELS = {
  platform: 'platform',
  platform_details: 'platform details',
  af_filter: 'allele frequency filter',
  quality_filter: 'quality filter',
  gene_list_id: 'gene list',
  region_file_id: 'region filter',
  data_notes: 'data notes'
} as const
export type DataInfoField = keyof typeof DATA_INFO_LABELS

const FIELDS = Object.keys(DATA_INFO_LABELS) as DataInfoField[]
const isIdField = (field: DataInfoField): boolean => field.endsWith('_id')

type StoredInfo = CaseDataInfo | null | undefined
const textOf = (info: StoredInfo, field: DataInfoField): string | null =>
  normalizedComment(info?.[field]?.toString())

interface Change {
  field: DataInfoField
  text: string | null
  seen: ReadonlySet<string | null>
}

export function useDataInfoForm(
  caseId: () => number,
  /** Undefined while it is not loaded. */
  stored: () => StoredInfo
) {
  const cache = useQueryCache()
  const drafts = Object.fromEntries(
    FIELDS.map((field) => [field, useCommentDraft(() => textOf(stored(), field))])
  ) as Record<DataInfoField, ReturnType<typeof useCommentDraft>>

  /** The case the fields are filled for. */
  const formCaseId = ref<number | null>(null)
  watch(
    [caseId, stored],
    ([id, info], [previousId]) => {
      if (id !== previousId) formCaseId.value = null
      const isNew = formCaseId.value !== id
      for (const draft of Object.values(drafts)) {
        if (!isNew && !draft.isUntouched.value) continue
        const typed = draft.text.value
        draft.open()
        // The user's own save: what is typed stays, also a space at its end.
        if (!isNew && normalizedComment(typed) === draft.value.value) draft.text.value = typed
      }
      if (info !== undefined) formCaseId.value = id
    },
    { immediate: true }
  )

  /** The form holds this case's data; nothing may be written before. */
  const isReady = (id: number = caseId()): boolean => formCaseId.value === id && caseId() === id

  /** Shows what was just read or saved, without reading the tab's lists again. */
  function setStored(id: number, dataInfo: CaseDataInfo | null): void {
    const { key } = caseDataInfoQuery(id)
    const loaded = cache.getQueryData(key)
    if (loaded !== undefined) cache.setQueryData(key, { ...loaded, dataInfo })
  }

  /**
   * Stops when another database is open: `id` is another case there. A field that
   * somebody else changed does not hold up the others: they are sent once more.
   */
  async function write(
    id: number,
    changes: Change[],
    isSameDatabase: () => boolean
  ): Promise<void> {
    const { caseMetadata } = queryApi()
    const refused = new Set<string>()
    for (;;) {
      if (!isSameDatabase()) return
      const allowed = changes.filter(({ field }) => !refused.has(field))
      if (allowed.length === 0) break
      const updates = Object.fromEntries(
        allowed.map(({ field, text }) => [
          field,
          isIdField(field) && text !== null ? Number(text) : text
        ])
      ) as CaseDataInfoUpdates
      const expected = Object.fromEntries(
        allowed.map(({ field, seen }) => [field, expectedOf(seen)])
      )
      const answer = await caseMetadata.upsertDataInfo(id, updates, expected)
      const conflict = storedValueConflict(answer)
      if (conflict === null) {
        const saved = unwrapIpcResult(answer)
        if (isSameDatabase()) setStored(id, saved)
        break
      }
      for (const field of conflict.changed) refused.add(field)
    }
    const [first] = changes.filter(({ field }) => refused.has(field))
    if (first === undefined || !isSameDatabase()) return
    if (refused.size === changes.length) {
      const current = unwrapIpcResult(await caseMetadata.getDataInfo(id))
      if (isSameDatabase()) setStored(id, current)
    }
    throw new NotSentError(notSaved(DATA_INFO_LABELS[first.field]))
  }

  useUnsavedEdit(
    () => {
      const changed = FIELDS.filter((field) => isReady() && !drafts[field].isUntouched.value)
      return changed.length === 0
        ? null
        : `Data info: ${changed.map((field) => DATA_INFO_LABELS[field]).join(', ')}`
    },
    () => true
  )

  let lastWrite: Promise<void> = Promise.resolve()

  /** Saves what was changed, one save after the other. */
  function save(): Promise<void> {
    const id = caseId()
    if (!isReady(id)) return Promise.resolve()
    const changes = FIELDS.filter(
      (field) => !drafts[field].isUntouched.value && !drafts[field].isConflict.value
    ).map((field): Change => {
      const { value, seen, markSeen } = drafts[field]
      const change = { field, text: value.value, seen: seen.value }
      markSeen(value.value)
      return change
    })
    if (changes.length === 0) return Promise.resolve()
    const isSameDatabase = openDatabaseCheck()
    const next = lastWrite.then(() => write(id, changes, isSameDatabase))
    lastWrite = next.catch(() => undefined)
    return next
  }

  const textField = (field: DataInfoField) =>
    computed({
      get: () => drafts[field].text.value,
      set: (text: string | null) => (drafts[field].text.value = text ?? '')
    })
  const idField = (field: DataInfoField) =>
    computed({
      get: () => (drafts[field].text.value === '' ? null : Number(drafts[field].text.value)),
      set: (id: number | null) => (drafts[field].text.value = id?.toString() ?? '')
    })

  return {
    isReady,
    save,
    platform: textField('platform'),
    platformDetails: textField('platform_details'),
    afFilter: textField('af_filter'),
    qualityFilter: textField('quality_filter'),
    dataNotes: textField('data_notes'),
    selectedGeneListId: idField('gene_list_id'),
    selectedRegionFileId: idField('region_file_id'),
    conflicts: computed(() =>
      FIELDS.filter((field) => drafts[field].isConflict.value).map((field) => ({
        field,
        stored: textOf(stored(), field)
      }))
    ),
    keepStored: (field: DataInfoField): void => drafts[field].open(),
    replaceStored: (field: DataInfoField): Promise<void> => {
      drafts[field].markSeen(textOf(stored(), field))
      return save()
    }
  }
}
