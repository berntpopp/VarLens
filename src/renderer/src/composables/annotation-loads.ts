/** Loads annotation rows into the cache (`annotation-cache.ts`), in batches. */
import { logService } from '../services/LogService'
import type { BatchAnnotationKey, WindowAPI } from '../../../shared/types/api'
import { isIpcError, unwrapIpcResult } from '../../../shared/types/errors'
import {
  annotationsChanged,
  caseRow,
  databaseSession,
  forgetValueTimes,
  globalRow,
  hasUnansweredWrite,
  isAnnotationKnown,
  isCurrentRead,
  mustBeRead,
  nextClockTime,
  readCaseAnnotation,
  rowKey,
  storeRead,
  variantKey,
  type AnnotationRow,
  type AnnotationRowRef,
  type VariantCoords
} from './annotation-cache'

/**
 * `caseId: null` loads the global annotations of `build` only. A case load
 * brings the global ones of its case along; they are kept once the build is
 * known (the list of cases may still be loading).
 */
export interface AnnotationLoadScope {
  caseId: number | null
  build: string | null
}

/** A row to load; a case row needs its `variants.id`. */
export type LoadVariant = VariantCoords & { id?: number; is_starred?: boolean }

export interface LoadOptions {
  /** Read again what is known or already being read. */
  again?: boolean
}

export const errorText = (e: unknown): string =>
  isIpcError(e) ? (e.userMessage ?? e.message) : e instanceof Error ? e.message : String(e)

/** How long views wait for a read; its answer is still stored when it comes later. */
const READ_TIMEOUT_MS = 15_000

export function answeredWithin<T>(
  answer: Promise<T>,
  ms: number,
  notAnswered: () => Error
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(notAnswered()), ms)
    answer.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

interface Read {
  startedAt: number
  /** Resolves false when it failed. */
  isDone: Promise<boolean>
}
type Answer = Record<string, { global: AnnotationRow | null; perCase: AnnotationRow | null }>
/** Reads in flight, by row of the open database. */
const reading = new Map<string, Read>()
let readsInFlight = 0
const readingKey = (row: AnnotationRowRef): string => `${databaseSession()}:${rowKey(row)}`

function rowsOf({ caseId, build }: AnnotationLoadScope, v: LoadVariant): AnnotationRowRef[] {
  const global = globalRow(build, v)
  return [
    ...(caseId !== null && v.id !== undefined ? [caseRow(caseId, v.id, v)] : []),
    ...(global === null ? [] : [global])
  ]
}

/** Table rows whose star was compared: from then on the cache is the newer one. */
const compared = new WeakSet<LoadVariant>()

/** The table's own star differs: another view or user changed the row since it was loaded. */
function isOutdated({ caseId }: AnnotationLoadScope, v: LoadVariant): boolean {
  if (caseId === null || v.id === undefined || v.is_starred === undefined) return false
  const row = caseRow(caseId, v.id, v)
  if (compared.has(v) || !isAnnotationKnown(row) || hasUnansweredWrite(row)) return false
  compared.add(v)
  return (readCaseAnnotation(caseId, v.id)?.starred === 1) !== v.is_starred
}

/** The answer has one entry per locus, so variants that share one go into separate requests. */
function inRequests(variants: LoadVariant[]): LoadVariant[][] {
  const requests: Array<Map<string, LoadVariant>> = []
  for (const v of variants) {
    const locus = variantKey(v)
    let request = requests.find((r) => !r.has(locus))
    if (request === undefined) requests.push((request = new Map()))
    request.set(locus, v)
  }
  return requests.map((r) => [...r.values()])
}

async function request(
  api: WindowAPI,
  { caseId, build }: AnnotationLoadScope,
  variants: LoadVariant[]
): Promise<Answer> {
  const session = databaseSession()
  const keys = variants.map(({ chr, pos, ref, alt, id }): BatchAnnotationKey => ({
    chr,
    pos,
    ref,
    alt,
    ...(caseId !== null && id !== undefined ? { variantId: id } : {})
  }))
  const answer = unwrapIpcResult(
    await api.annotations.batchGet(caseId, keys, caseId === null ? build : null)
  )
  if (databaseSession() !== session) throw new Error('another database was opened')
  return answer
}

function storeAnswer(
  scope: AnnotationLoadScope,
  variants: LoadVariant[],
  answer: Answer,
  startedAt: number
): void {
  for (const v of variants) {
    const entry: Answer[string] | undefined = answer[variantKey(v)]
    for (const row of rowsOf(scope, v)) {
      const value = (row.kind === 'case' ? entry?.perCase : entry?.global) ?? null
      // Never a sibling's annotation (another transcript row of the same locus).
      const isSibling = row.kind === 'case' && value !== null && (value.variant_id ?? v.id) !== v.id
      storeRead(row, isSibling ? null : value, startedAt)
    }
  }
  annotationsChanged()
}

function startReading(
  api: WindowAPI,
  scope: AnnotationLoadScope,
  variants: LoadVariant[]
): Promise<boolean> {
  const keys = variants.flatMap((v) => rowsOf(scope, v).map(readingKey))
  const startedAt = nextClockTime()
  // Together with storing the answer: a load that starts later must not wait for this one.
  const close = (): void => {
    for (const key of keys) if (reading.get(key)?.startedAt === startedAt) reading.delete(key)
  }
  readsInFlight++
  const stored = request(api, scope, variants)
    .then((answer) => {
      close()
      storeAnswer(scope, variants, answer, startedAt)
    })
    .finally(() => {
      if (--readsInFlight === 0) forgetValueTimes()
    })
  const isDone = answeredWithin(stored, READ_TIMEOUT_MS, () => new Error('no answer'))
    .then(() => true)
    .catch((error) => {
      close()
      logService.warn(
        `Failed to load ${scope.caseId === null ? 'global ' : ''}annotations: ` + errorText(error),
        'annotations'
      )
      return false
    })
  for (const key of keys) reading.set(key, { startedAt, isDone })
  return isDone
}

/**
 * Loads the rows of these variants that are not known yet. Resolves once all
 * of them were read, also by a load already in flight; false when one failed.
 */
export async function loadAnnotationRows(
  api: WindowAPI | undefined,
  scope: AnnotationLoadScope,
  variants: LoadVariant[],
  { again = false }: LoadOptions = {}
): Promise<boolean> {
  if (api === undefined || (scope.caseId === null && scope.build === null)) return false
  databaseSession()
  const reads = new Set<Promise<boolean>>()
  const needed = new Map<string, LoadVariant>()
  for (const v of variants) {
    const rows = rowsOf(scope, v)
    if (rows.length === 0) continue
    if (!again && !isOutdated(scope, v)) {
      const missing = rows.filter(mustBeRead)
      const inFlight = missing.flatMap((row) => {
        const read = reading.get(readingKey(row))
        return read !== undefined && isCurrentRead(row, read.startedAt) ? [read.isDone] : []
      })
      if (inFlight.length === missing.length) {
        for (const isDone of inFlight) reads.add(isDone)
        continue
      }
    }
    needed.set(rowKey(rows[0]), v)
  }
  for (const request of inRequests([...needed.values()])) {
    reads.add(startReading(api, scope, request))
  }
  return (await Promise.all(reads)).every(Boolean)
}

const scopeOf = (row: AnnotationRowRef): AnnotationLoadScope =>
  row.kind === 'case' ? { caseId: row.caseId, build: null } : { caseId: null, build: row.build }

const variantOf = (row: AnnotationRowRef): LoadVariant => {
  const { chr, pos, ref, alt } = row
  return { chr, pos, ref, alt, ...(row.kind === 'case' ? { id: row.variantId } : {}) }
}

export const loadAnnotationRow = (
  api: WindowAPI | undefined,
  row: AnnotationRowRef
): Promise<boolean> => loadAnnotationRows(api, scopeOf(row), [variantOf(row)])

/** Reads these rows of one case or one build again: something may have changed them. */
export async function rereadAnnotations(
  api: WindowAPI,
  rows: AnnotationRowRef[]
): Promise<boolean> {
  if (rows.length === 0) return true
  return loadAnnotationRows(api, scopeOf(rows[0]), rows.map(variantOf), { again: true })
}
