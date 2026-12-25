/**
 * Which stored record a write task changes, so that both backends can compare
 * it with what the caller has seen before they write (`expected-values.ts`).
 * Annotations are not here: their repositories read the old row for the audit
 * trail anyway.
 */
import type { ExpectedValues } from '../../shared/types/expected-values'
import { StoredValueChangedError } from '../database/errors'
import { assertExpectedValues } from './expected-values'
import type { StorageWriteTask } from './write-executor'
import { hpoTermStatus, resolveHpoTermFlags } from '../../shared/utils/hpo-term-flags'

type Row = Record<string, unknown>
export type RecordKey = Record<string, string | number>

/** Rows that belong to the record and are compared as one field. */
interface StoredList {
  field: string
  table: string
  key: RecordKey
  entry: (row: Row) => unknown
}

export interface StoredRecord {
  /** The record's own row; missing for a pure list of links. */
  row?: { table: string; key: RecordKey }
  list?: StoredList
  /** The row's comparable fields (`undefined`: no such row). */
  fields: (row: Row | undefined) => Row
  /** The fields as the task leaves them. */
  next: object
  /**
   * For a record that may not exist yet: the columns a row cannot do without.
   * PostgreSQL inserts such a row to hold the place while it compares.
   */
  placeholder?: Row
  /** A write to a record that is gone: refused, or (`delete`) nothing left to do. */
  whenMissing: 'refuse' | 'delete' | 'create'
}

const columns =
  (...names: string[]) =>
  (row: Row | undefined): Row =>
    Object.fromEntries(names.map((name) => [name, row?.[name] ?? null]))

const byId = (
  table: string,
  id: number,
  fields: StoredRecord['fields'],
  next?: object
): StoredRecord => ({
  row: { table, key: { id } },
  fields,
  next: next ?? {},
  whenMissing: next === undefined ? 'delete' : 'refuse'
})

/** `next` undefined: the task deletes the row. */
const byCase = (
  table: string,
  key: RecordKey,
  fields: StoredRecord['fields'],
  placeholder: Row,
  next?: object
): StoredRecord => ({
  row: { table, key },
  fields,
  next: next ?? {},
  placeholder,
  whenMissing: next === undefined ? 'delete' : 'create'
})

const METADATA = columns('affected_status', 'sex', 'notes', 'age', 'date_of_birth')
const DATA_INFO = columns(
  'platform',
  'platform_details',
  'af_filter',
  'gene_list_filter',
  'region_filter',
  'quality_filter',
  'data_notes',
  'gene_list_id',
  'region_file_id'
)
const COHORT_GROUP = columns('name', 'description')
// `updated_at` stands for all of it where a list shows only a part, e.g. before a delete.
const NAMED = columns('name', 'description', 'updated_at')
const METRIC = columns('numeric_value', 'text_value', 'date_value')
const PANEL = columns('name', 'description', 'version', 'updated_at')

const hpoTerm = (row: Row | undefined): Row => ({
  status:
    row === undefined
      ? null
      : hpoTermStatus({ excluded: Boolean(row.excluded), key: Boolean(row.key) })
})

const preset = (row: Row | undefined): Row => ({
  name: row?.name ?? null,
  description: row?.description ?? null,
  filterJson: row === undefined ? null : JSON.parse(String(row.filter_json)),
  kind: row?.kind ?? null,
  isVisible: row === undefined ? null : Boolean(row.is_visible),
  sortOrder: row?.sort_order ?? null,
  updatedAt: row?.updated_at ?? null
})

const panelGenes = (panelId: number): StoredList => ({
  field: 'genes',
  table: 'panel_genes',
  key: { panel_id: panelId },
  entry: (row) => ({ hgncId: row.hgnc_id, symbol: row.symbol })
})

const listGenes = (listId: number): StoredList => ({
  field: 'genes',
  table: 'gene_list_items',
  key: { gene_list_id: listId },
  entry: (row) => row.gene_symbol
})

const groupMembers = (groupId: number): StoredList => ({
  field: 'members',
  table: 'analysis_group_members',
  key: { group_id: groupId },
  entry: (row) => ({
    caseId: Number(row.case_id),
    role: row.role,
    affectedStatus: row.affected_status,
    individualId: row.individual_id
  })
})

const links = (field: string, table: string, key: RecordKey, column: string, ids: number[]) => ({
  list: { field, table, key, entry: (row: Row) => Number(row[column]) },
  fields: () => ({}),
  next: { [field]: ids },
  whenMissing: 'create' as const
})

/** Undefined for a task whose record cannot be compared. */
export function storedRecordOf(task: StorageWriteTask): StoredRecord | undefined {
  const now = Date.now()
  const stamps = { created_at: now, updated_at: now }
  switch (task.type) {
    case 'case-metadata:upsert':
    case 'case-metadata:upsertDataInfo': {
      const [caseId, updates] = task.params
      const isMetadata = task.type === 'case-metadata:upsert'
      const table = isMetadata ? 'case_metadata' : 'case_data_info'
      return byCase(table, { case_id: caseId }, isMetadata ? METADATA : DATA_INFO, stamps, updates)
    }
    case 'case-metadata:updateCohort':
      return byId('cohort_groups', task.params[0], COHORT_GROUP, task.params[1])
    case 'case-metadata:deleteCohort':
      return byId('cohort_groups', task.params[0], COHORT_GROUP)
    case 'case-metadata:setCohorts': {
      const [caseId, ids] = task.params
      return links('cohortIds', 'case_cohort_links', { case_id: caseId }, 'cohort_id', ids)
    }
    case 'case-metadata:assignHpoTerm':
    case 'case-metadata:removeHpoTerm': {
      const [caseId, hpoId] = task.params
      const flags = task.type === 'case-metadata:assignHpoTerm' ? task.params[3] : undefined
      const key = { case_id: caseId, hpo_id: hpoId }
      const placeholder = { hpo_label: '', created_at: now }
      const next =
        task.type === 'case-metadata:removeHpoTerm'
          ? undefined
          : { status: hpoTermStatus(resolveHpoTermFlags(flags ?? {})) }
      return byCase('case_hpo_terms', key, hpoTerm, placeholder, next)
    }
    case 'case-metadata:upsertExternalId':
    case 'case-metadata:deleteExternalId': {
      const [caseId, idType, idValue] = task.params
      const key = { case_id: caseId, id_type: idType }
      const placeholder = { id_value: '', created_at: now }
      const next = idValue === undefined ? undefined : { id_value: idValue }
      return byCase('case_external_ids', key, columns('id_value'), placeholder, next)
    }
    case 'case-metrics:upsert':
    case 'case-metrics:delete': {
      const [caseId, metricId, value] = task.params
      const key = { case_id: caseId, metric_id: metricId }
      const next =
        value === undefined
          ? undefined
          : { numeric_value: null, text_value: null, date_value: null, ...value }
      return byCase('case_metrics', key, METRIC, stamps, next)
    }
    case 'case-comments:update':
      return byId('case_comments', task.params[0], columns('content'), { content: task.params[1] })
    case 'case-comments:delete':
      return byId('case_comments', task.params[0], columns('content'))

    case 'tags:update':
      return byId('tags', task.params[0], columns('name', 'color'), task.params[1])
    case 'tags:delete':
      return byId('tags', task.params[0], columns('name', 'color'))
    case 'tags:setVariantTags': {
      const [caseId, variantId, ids] = task.params
      const key = { case_id: caseId, variant_id: variantId }
      return links('tagIds', 'variant_tags', key, 'tag_id', ids)
    }

    case 'presets:update':
      return byId('filter_presets', task.params[0], preset, task.params[1])
    case 'presets:delete':
      return byId('filter_presets', task.params[0], preset)

    case 'panels:update':
    case 'panels:delete': {
      const [id, updates] = task.params
      return { ...byId('panels', id, PANEL, updates), list: panelGenes(id) }
    }
    case 'panels:setGenes': {
      const [id, genes] = task.params
      return { ...byId('panels', id, PANEL, { genes }), list: panelGenes(id) }
    }
    case 'gene-lists:delete':
      return { ...byId('gene_lists', task.params[0], NAMED), list: listGenes(task.params[0]) }
    case 'gene-lists:setGenes': {
      const [id, entered] = task.params
      const genes = entered.map((gene) => gene.trim().toUpperCase()).filter(Boolean)
      return { ...byId('gene_lists', id, NAMED, { genes }), list: listGenes(id) }
    }

    case 'analysis-groups:update':
    case 'analysis-groups:delete': {
      const [id, updates] = task.params
      return { ...byId('analysis_groups', id, NAMED, updates), list: groupMembers(id) }
    }
    case 'transcripts:switch':
    case 'transcripts:insertAndSwitch': {
      const [id, chosen] = task.params
      const transcript = typeof chosen === 'string' ? chosen : chosen.transcript_id
      return byId('variants', id, columns('transcript'), { transcript })
    }
    default:
      return undefined
  }
}

/** Reads the rows of a record; in PostgreSQL also locks them until the transaction ends. */
export type FoundRecord = { row: Row | undefined; listRows: Row[] }

/** False: the record is gone, and the task would only have deleted it. Throws on a conflict. */
export function mayWrite(
  record: StoredRecord,
  expected: ExpectedValues,
  { row, listRows }: FoundRecord
): boolean {
  if (record.row !== undefined && row === undefined) {
    // An id is never given out again; under a natural key somebody may add a new record any time.
    if (record.whenMissing === 'delete') return record.placeholder === undefined
    if (record.whenMissing === 'refuse') {
      throw new StoredValueChangedError({ stored: null, changed: Object.keys(expected) })
    }
  }
  const { list } = record
  const stored = {
    ...record.fields(row),
    ...(list === undefined ? {} : { [list.field]: listRows.map(list.entry) })
  }
  assertExpectedValues(expected, stored, record.next)
  return true
}
