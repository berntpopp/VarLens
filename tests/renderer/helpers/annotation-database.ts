/**
 * An in-memory annotation database behind the mocked `window.api`. A request
 * is carried out and answered as two separate steps, so a test can delay,
 * reorder or lose either. Without `hold` both happen at once.
 */
import { vi } from 'vitest'
import {
  mergedOverrideReasonMissing,
  OVERRIDE_REASON_REQUIRED
} from '../../../src/shared/acmg/acmg-evidence'
import {
  announceOutdated,
  annotationsChanged,
  nextClockTime,
  outdateRows,
  storeRead,
  type AnnotationRow,
  type AnnotationRowRef,
  type VariantCoords
} from '../../../src/renderer/src/composables/annotation-cache'
import type {
  ExpectedValues,
  ExpectedValuesByVariant
} from '../../../src/shared/types/expected-values'
import {
  annotationValues,
  assertExpectedByVariant
} from '../../../src/main/storage/expected-values'
import { toSerializableError } from '../../../src/main/ipc/serializable-error'
import { createMockApi } from '../../utils/mock-api'
import { refusalOf } from './guarded-save'

export type Row = Record<string, unknown>
type Name = 'batchGet' | 'upsertPerCase' | 'upsertGlobal' | 'batchUpsertPerCase'

export interface OpenRequest {
  name: Name
  args: unknown[]
  /** The server carries it out. */
  land: () => void
  /** The client gets the answer (after carrying it out, if that is still to come). */
  answer: () => void
  /** The connection breaks: no answer, whether carried out or not. */
  lose: () => void
}

export const refusal = (message: string): object => ({
  code: 'INVALID_PARAMETERS',
  message,
  userMessage: message
})

/** Another session changed rows of this case (null: of any), and the views have been told. */
export function outdateCase(caseId: number | null): void {
  outdateRows(caseId === null ? null : { caseId, variantId: null })
  announceOutdated()
}

const locusOf = (v: VariantCoords): string => `${v.chr}:${v.pos}:${v.ref}:${v.alt}`
/** The server knows the build of a case, whatever the client knows. */
export type BuildOfCase = (caseId: number) => string | null

export class AnnotationDatabase {
  readonly rows = new Map<string, Row>()
  /** Requests on their way, oldest first (only while `hold` matches). */
  readonly open: OpenRequest[] = []
  /** Every write carried out, in order. */
  readonly writes: unknown[][] = []
  hold: (name: Name) => boolean = () => false
  /** The next requests of this kind the server refuses. */
  refuse: (name: Name) => boolean = () => false
  readonly api = createMockApi()
  private time = 0

  constructor(private readonly buildOf: BuildOfCase = () => 'GRCh38') {
    const { api } = this
    const on = (name: Name, run: (...args: never[]) => unknown): void => {
      Object.assign(api.annotations, {
        [name]: vi.fn((...args: never[]) => this.request(name, args, () => run(...args)))
      })
    }
    on('batchGet', (caseId: number | null, variants: never, build: string | null) =>
      this.batchGet(caseId, variants, build)
    )
    on(
      'upsertPerCase',
      (caseId: number, variantId: number, updates: Row, expected?: ExpectedValues) => {
        const key = `${caseId}/${variantId}`
        return (
          refusalOf(expected, annotationValues(this.rows.get(key) ?? null), updates) ??
          this.write(key, { case_id: caseId, variant_id: variantId }, updates)
        )
      }
    )
    on(
      'upsertGlobal',
      (
        ...[chr, pos, ref, alt, updates, build, expected]: [
          ...[string, number, string, string, Row, string],
          ExpectedValues?
        ]
      ) => {
        const at = { chr, pos, ref, alt }
        const key = `${build}/${locusOf(at)}`
        return (
          refusalOf(expected, annotationValues(this.rows.get(key) ?? null), updates) ??
          this.write(key, { ...at, genome_build: build }, updates)
        )
      }
    )
    on('batchUpsertPerCase', (...args: [number, number[], Row, ExpectedValuesByVariant?]) => {
      const [caseId, ids, { tag_id, ...updates }, expected] = args
      const keys = ids.map((id) => `${caseId}/${id}`)
      try {
        const storedOf = (id: number): Row => annotationValues(this.caseAnnotation(caseId, id))
        assertExpectedByVariant(expected, storedOf, updates)
      } catch (error) {
        return toSerializableError(error)
      }
      if (keys.some((key) => mergedOverrideReasonMissing(updates, this.rows.get(key) ?? null))) {
        return refusal(OVERRIDE_REASON_REQUIRED)
      }
      if (tag_id === undefined || Object.keys(updates).length > 0) {
        ids.forEach((id, i) => this.write(keys[i], { case_id: caseId, variant_id: id }, updates))
      }
      return { updatedCount: ids.length }
    })
    window.api = api as unknown as typeof window.api
  }

  caseAnnotation = (caseId: number, variantId: number): Row | null =>
    this.rows.get(`${caseId}/${variantId}`) ?? null
  globalAnnotation = (build: string, at: VariantCoords): Row | null =>
    this.rows.get(`${build}/${locusOf(at)}`) ?? null

  /** Stores a row as another user or an earlier session would. */
  write(key: string, ids: Row, updates: Row): Row | object {
    const stored = this.rows.get(key) ?? null
    if (mergedOverrideReasonMissing(updates, stored)) return refusal(OVERRIDE_REASON_REQUIRED)
    const { starred, ...rest } = updates
    delete rest.user_name
    this.writes.push([key, updates])
    const now = ++this.time
    const row = {
      id: this.rows.size + 1,
      starred: 0,
      acmg_classification: null,
      acmg_evidence: null,
      ...(key.includes(':') ? { global_comment: null } : { per_case_comment: null }),
      created_at: now,
      ...stored,
      ...ids,
      ...rest,
      ...(starred === undefined ? {} : { starred: starred === true || starred === 1 ? 1 : 0 }),
      updated_at: now
    }
    this.rows.set(key, row)
    return { ...row }
  }

  seedCase(caseId: number, variantId: number, updates: Row): void {
    this.write(`${caseId}/${variantId}`, { case_id: caseId, variant_id: variantId }, updates)
    this.writes.length = 0
  }

  seedGlobal(build: string, at: VariantCoords, updates: Row): void {
    const { chr, pos, ref, alt } = at
    this.write(`${build}/${locusOf(at)}`, { chr, pos, ref, alt, genome_build: build }, updates)
    this.writes.length = 0
  }

  private batchGet(
    caseId: number | null,
    variants: Array<VariantCoords & { variantId?: number }>,
    build: string | null
  ): Row {
    const under = caseId === null ? build : this.buildOf(caseId)
    const copy = (row: Row | null): Row | null => (row === null ? null : { ...row })
    return Object.fromEntries(
      variants.map((v) => [
        locusOf(v),
        {
          global: under === null ? null : copy(this.globalAnnotation(under, v)),
          perCase:
            caseId === null || v.variantId === undefined
              ? null
              : copy(this.caseAnnotation(caseId, v.variantId))
        }
      ])
    )
  }

  private request(name: Name, args: unknown[], run: () => unknown): Promise<unknown> {
    const isRefused = this.refuse(name)
    return new Promise((resolve, reject) => {
      let result: { value: unknown } | undefined
      const land = (): void => {
        result ??= { value: isRefused ? refusal('refused') : run() }
      }
      const close = (settle: () => void) => (): void => {
        const at = this.open.indexOf(request)
        if (at !== -1) this.open.splice(at, 1)
        settle()
      }
      const request: OpenRequest = {
        name,
        args,
        land,
        answer: close(() => {
          land()
          resolve(result?.value)
        }),
        lose: close(() => reject(new TypeError('Failed to fetch')))
      }
      if (this.hold(name)) this.open.push(request)
      else request.answer()
    })
  }
}

/** Puts a row into the cache as a finished load does. */
export function cacheAnnotation(row: AnnotationRowRef, value: Row | null): void {
  storeRead(row, value as AnnotationRow | null, nextClockTime())
  annotationsChanged()
}
