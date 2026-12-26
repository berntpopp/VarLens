/**
 * The annotation rows the renderer knows, shared by every view and editor.
 *
 * One entry per database row: a case annotation is addressed by case and
 * variant id, a global one by genome build and coordinates (#577). A row
 * therefore means the same whatever case, build or tab is open, and nothing
 * here has to follow the view. What is shown is the last value the database
 * confirmed plus the writes it has not answered yet.
 *
 * Reading is done here, loading in `annotation-loads.ts`, and writing only in
 * `annotation-writes.ts`.
 */
import { shallowRef, triggerRef } from 'vue'
import type {
  CaseVariantAnnotation,
  VariantAnnotation
} from '../../../shared/types/database-entities'
import { LruMap } from '../../../shared/utils/lru-map'
import { useDatabaseStore } from '../stores/databaseStore'
import { createReadValue, type ReadValue } from './read-values'

export interface VariantCoords {
  chr: string
  pos: number
  ref: string
  alt: string
}

export type CaseRowRef = VariantCoords & { kind: 'case'; caseId: number; variantId: number }
export type GlobalRowRef = VariantCoords & { kind: 'global'; build: string }
/** One row of `case_variant_annotations` or `variant_annotations`. */
export type AnnotationRowRef = CaseRowRef | GlobalRowRef

export type AnnotationRow = Partial<CaseVariantAnnotation> & Partial<VariantAnnotation>

/** A shown page has two rows per variant; least recently used ones go first. */
export const MAX_CACHED_ROWS = 10_000

/** What the database confirmed; `null` where it stores nothing. */
const confirmed = new LruMap<string, AnnotationRow | null>(MAX_CACHED_ROWS, (key) =>
  outdated.delete(key)
)
/** The changing rows, as the user can have read them. */
const readRows = new LruMap<string, ReadValue<AnnotationRow | null>>(MAX_CACHED_ROWS)
/** Changes the database has not answered yet, oldest first. */
const unanswered = new Map<string, AnnotationRow[]>()
/** Triggered after every change of the two maps above; read it to depend on them. */
const changes = shallowRef(0)

/** Rows the cache still shows although another session may have changed them. */
const outdated = new Set<string>()
/** Rises whenever rows become outdated: views then load what they show again. */
export const outdatedCount = shallowRef(0)

const coordsOf = ({ chr, pos, ref, alt }: VariantCoords): VariantCoords => ({ chr, pos, ref, alt })

/** Locus key of the batch lookup (`chr:pos:ref:alt`). */
export function variantKey({ chr, pos, ref, alt }: VariantCoords): string {
  return `${chr}:${pos}:${ref}:${alt}`
}

export const caseRow = (caseId: number, variantId: number, at: VariantCoords): CaseRowRef => ({
  kind: 'case',
  caseId,
  variantId,
  ...coordsOf(at)
})

/** Null while the build is unknown: the same position is another base in another build. */
export const globalRow = (build: string | null, at: VariantCoords): GlobalRowRef | null =>
  build === null ? null : { kind: 'global', build, ...coordsOf(at) }

const casePrefix = (caseId: number): string => `case:${caseId}:`
const caseKey = (caseId: number, variantId: number): string => `${casePrefix(caseId)}${variantId}`
const globalKey = (build: string, at: VariantCoords): string => `global:${build}:${variantKey(at)}`

export const rowKey = (row: AnnotationRowRef): string =>
  row.kind === 'case' ? caseKey(row.caseId, row.variantId) : globalKey(row.build, row)

function withUnanswered<T extends AnnotationRow | null | undefined>(
  key: string,
  stored: T
): T | AnnotationRow {
  const changesOfRow = unanswered.get(key)
  return changesOfRow === undefined ? stored : Object.assign({}, stored, ...changesOfRow)
}

function read(key: string): AnnotationRow | null | undefined {
  void changes.value
  return withUnanswered(key, confirmed.get(key))
}

/** Every change of a confirmed row goes through here. `own`: what the user changed in it. */
function confirm(key: string, value: AnnotationRow | null, own?: AnnotationRow): void {
  const before = confirmed.get(key)
  confirmed.set(key, value)
  if (before === undefined) return void readRows.delete(key) // shown for the first time
  let row = readRows.get(key)
  if (row === undefined) {
    readRows.set(key, (row = createReadValue()))
    row.show(before)
  }
  if (own !== undefined) row.own((shown) => ({ ...shown, ...own }))
  row.show(value)
}

/** `null`: nothing stored; `undefined`: not loaded. */
export const readAnnotation = (row: AnnotationRowRef): AnnotationRow | null | undefined =>
  read(rowKey(row))

export const readCaseAnnotation = (
  caseId: number,
  variantId: number
): CaseVariantAnnotation | null | undefined =>
  read(caseKey(caseId, variantId)) as CaseVariantAnnotation | null | undefined

export function readGlobalAnnotation(
  build: string | null,
  at: VariantCoords
): VariantAnnotation | null | undefined {
  const row = globalRow(build, at)
  void changes.value
  return row === null ? undefined : (readAnnotation(row) as VariantAnnotation | null | undefined)
}

/** The stored value without unanswered changes; `undefined`: not loaded. */
export function confirmedAnnotation(row: AnnotationRowRef): AnnotationRow | null | undefined {
  void changes.value
  return confirmed.get(rowKey(row))
}

/** What the user can have read of a row, with and without its unanswered changes. */
export type ShownAnnotation = ReadonlyArray<AnnotationRow | null | undefined>

/** Take it at the click, or when a menu opens: later, another user's change may be in the list. */
export function shownAnnotation(row: AnnotationRowRef): ShownAnnotation {
  const key = rowKey(row)
  const stored = confirmedAnnotation(row)
  const read = stored === undefined ? undefined : readRows.get(key)?.read()
  const shown = read === undefined ? stored : read
  return [withUnanswered(key, shown), shown]
}

/** The stored value is known. A write on a row that was never loaded shows only its own fields. */
export function isAnnotationKnown(row: AnnotationRowRef): boolean {
  void changes.value
  return confirmed.has(rowKey(row))
}

/** Unknown, or changed elsewhere since it was read. */
export const mustBeRead = (row: AnnotationRowRef): boolean =>
  !isAnnotationKnown(row) || outdated.has(rowKey(row))

export const hasUnansweredWrite = (row: AnnotationRowRef): boolean => unanswered.has(rowKey(row))

/** When the row was stored and last changed; null while nothing is stored. */
export const annotationTimestamps = (
  row: AnnotationRow | null | undefined
): { created_at: number; updated_at: number } | null =>
  row?.created_at === undefined || row.updated_at === undefined
    ? null
    : { created_at: row.created_at, updated_at: row.updated_at }

// ── Which value is newer ────────────────────────────────────────

let clock = 0
/** Clock time of the newest value of a row: its read's start, or its write's answer. */
const valueTime = new Map<string, number>()
/**
 * Clock time of the last change by another session: of a row (by its key), of
 * a case (by the start of its rows' keys).
 */
const elsewhereTime = new LruMap<string, number>(MAX_CACHED_ROWS, (_, time) => {
  // What is forgotten about one row holds for all of them.
  everyRowTime = Math.max(everyRowTime, time)
})
let everyRowTime = 0

export const nextClockTime = (): number => ++clock

/** Nothing older than the known values can arrive any more. */
export const forgetValueTimes = (): void => valueTime.clear()

/** No newer value than one read since `startedAt` is known. */
export const isCurrentRead = (row: AnnotationRowRef, startedAt: number): boolean =>
  startedAt >=
  Math.max(
    valueTime.get(rowKey(row)) ?? 0,
    everyRowTime,
    elsewhereTime.get(rowKey(row)) ?? 0,
    (row.kind === 'case' ? elsewhereTime.get(casePrefix(row.caseId)) : undefined) ?? 0
  )

/** Stores a value read since `startedAt`, unless a newer one is known. */
export function storeRead(
  row: AnnotationRowRef,
  value: AnnotationRow | null,
  startedAt: number
): void {
  if (!isCurrentRead(row, startedAt)) return
  const key = rowKey(row)
  valueTime.set(key, startedAt)
  confirm(key, value)
  outdated.delete(key)
}

/** Reads started before now may have missed a write that has just settled. */
export function outdateReads(rows: AnnotationRowRef[]): void {
  const now = nextClockTime()
  for (const row of rows) valueTime.set(rowKey(row), now)
}

/** What another session changed: one row, the rows of one case, or (null) any row. */
export type ChangedRows =
  { caseId: number; variantId: number | null } | { build: string; at: VariantCoords } | null

/**
 * Another session changed these rows, and reads under way may have missed it.
 * Views load what they show again after `announceOutdated`.
 */
export function outdateRows(changed: ChangedRows): void {
  const time = nextClockTime()
  if (changed !== null && ('build' in changed || changed.variantId !== null)) {
    const key =
      'build' in changed
        ? globalKey(changed.build, changed.at)
        : caseKey(changed.caseId, changed.variantId!)
    elsewhereTime.set(key, time)
    if (confirmed.has(key)) outdated.add(key)
    return
  }
  const prefix = changed === null ? '' : casePrefix(changed.caseId)
  if (changed === null) everyRowTime = time
  else elsewhereTime.set(prefix, time)
  for (const key of confirmed.keys()) if (key.startsWith(prefix)) outdated.add(key)
}

export const announceOutdated = (): void => void outdatedCount.value++

/**
 * Stores what a write left in the database. A row never loaded needs the
 * `whole` row. `own`: what of it the user changed; the rest may be somebody else's.
 */
export function storeWritten(
  row: AnnotationRowRef,
  patch: AnnotationRow,
  whole: boolean,
  own?: AnnotationRow
): void {
  const key = rowKey(row)
  if (whole || confirmed.has(key)) confirm(key, { ...confirmed.get(key), ...patch }, own)
}

/** Shows `patch` on these rows until the returned function is called. */
export function showUnanswered(rows: AnnotationRowRef[], patch: AnnotationRow): () => void {
  const added = rows.map((row) => {
    const key = rowKey(row)
    const ids = row.kind === 'case' ? { case_id: row.caseId, variant_id: row.variantId } : {}
    return { key, change: { ...ids, ...patch } }
  })
  for (const { key, change } of added) unanswered.set(key, [...(unanswered.get(key) ?? []), change])
  annotationsChanged()
  return () => {
    for (const { key, change } of added) {
      const rest = (unanswered.get(key) ?? []).filter((c) => c !== change)
      if (rest.length > 0) unanswered.set(key, rest)
      else unanswered.delete(key)
    }
  }
}

/** Call once after a group of changes. */
export const annotationsChanged = (): void => triggerRef(changes)

// ── Database ────────────────────────────────────────────────────

let openDatabase: string | null = null
let session = 0

/**
 * Identity of the open database, null when unknown. The revision tells apart
 * PostgreSQL profiles and a database recreated at the same path (F-42).
 */
function databaseIdentity(): string | null {
  try {
    const db = useDatabaseStore()
    return db.revision === 0 && db.currentPath === null ? null : `${db.revision}:${db.currentPath}`
  } catch {
    return null // no Pinia (unit tests)
  }
}

/** Changes when another database is opened; its rows start empty. */
export function databaseSession(): number {
  const current = databaseIdentity()
  if (current !== null && openDatabase !== null && current !== openDatabase) {
    session++
    unanswered.clear()
    clearAnnotationCache()
  }
  openDatabase = current ?? openDatabase
  return session
}

/** Forget the loaded rows (case switch: read them anew). Unanswered writes stay visible. */
export function clearAnnotationCache(): void {
  confirmed.clear()
  readRows.clear()
  outdated.clear()
  annotationsChanged()
}

/** Everything back to the start, for tests. */
export function resetAnnotationCache(): void {
  openDatabase = null
  session++
  unanswered.clear()
  valueTime.clear()
  elsewhereTime.clear()
  everyRowTime = 0
  clearAnnotationCache()
}
