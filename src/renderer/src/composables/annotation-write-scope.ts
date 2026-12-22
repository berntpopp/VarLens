/**
 * Which genome build, database and case an annotation write belongs to.
 *
 * Decided at the click: while a stored value is loaded or a save is answered,
 * the user may open another build, case or database, and a scope read then
 * would file the annotation there.
 */
import { hasInjectionContext, inject, toValue, type InjectionKey, type MaybeRefOrGetter } from 'vue'
import { useSettingsStore } from '../stores/settingsStore'
import { unwrapIpcResult } from '../../../shared/types/errors'
import type { WindowAPI } from '../../../shared/types/api'
import {
  beginAnnotationRequest,
  getAnnotationCacheEpoch,
  getCachedCaseId,
  getCurrentDbPath,
  isCacheOfBuild,
  type AnnotationUpdates,
  type AnnotationWriteScope,
  type VariantCoords
} from './annotation-cache'
import { upsert } from './annotation-scoped-ops'
import { inWriteOrder } from './annotation-write-order'

/** Current user name for the audit trail. */
export function getUserName(): string | undefined {
  try {
    const settings = useSettingsStore()
    return settings.userName || undefined
  } catch {
    // Pinia not available (e.g. in unit tests without store setup)
    return undefined
  }
}

/**
 * Genome build of the variants a view shows: global annotations are keyed by
 * it (#577). The case and cohort views provide it; a component outside them
 * (the details panel) passes `useAnnotations({ genomeBuild })`.
 */
export const AnnotationBuildKey: InjectionKey<MaybeRefOrGetter<string | null>> =
  Symbol('annotationBuild')

export interface UseAnnotationsOptions {
  genomeBuild?: MaybeRefOrGetter<string | null>
}

/** The build of this caller: its option, else the view's, else unknown. */
export function buildGetter(options: UseAnnotationsOptions): () => string | null {
  const source =
    options.genomeBuild ?? (hasInjectionContext() ? inject(AnnotationBuildKey, null) : null)
  return () => (source === null ? null : (toValue(source) ?? null))
}

export interface CapturedScope {
  build: string | null
  /** Nothing moved on since the click: a write may still go ahead. */
  isCurrent: () => boolean
  isSameDatabase: () => boolean
  /** The cache (still or again) shows this build and case, in this database. */
  isShown: () => boolean
}

/** Take at the click, before anything is awaited. `caseId: null` is the global scope. */
export function captureAnnotationScope(
  caseId: number | null,
  build: () => string | null
): CapturedScope {
  const atClick = build()
  const dbPath = beginAnnotationRequest(caseId, atClick)
  const epoch = getAnnotationCacheEpoch()
  const isSameDatabase = (): boolean => getCurrentDbPath() === dbPath
  return {
    build: atClick,
    isCurrent: () => isSameDatabase() && build() === atClick && getAnnotationCacheEpoch() === epoch,
    isSameDatabase,
    isShown: () => {
      const shownCase = getCachedCaseId()
      return (
        isSameDatabase() &&
        build() === atClick &&
        isCacheOfBuild(atClick) &&
        (caseId === null || shownCase === null || shownCase === caseId)
      )
    }
  }
}

/** Writes to a scope the cache does not show, leaving the one it shows untouched. */
export async function writeOutsideCache(
  api: WindowAPI,
  scope: AnnotationWriteScope,
  coords: VariantCoords,
  updates: AnnotationUpdates
): Promise<void> {
  unwrapIpcResult(
    await inWriteOrder(scope, coords, 'acmg', () => upsert(api, scope, coords, updates))
  )
}
