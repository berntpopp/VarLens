/**
 * Annotations of variants (star, ACMG class and evidence, comments), per case
 * and global: reading, loading and saving. An ACMG class is set with an Undo,
 * see `useAcmgUndo.ts`.
 *
 * This file is the public surface. The shared rows live in
 * `annotation-cache.ts`, loads in `annotation-loads.ts`, and every save goes
 * through `annotation-writes.ts`.
 */
import { hasInjectionContext, inject } from 'vue'
import { BUILD_COPY, GENOME_BUILDS } from '../../../shared/config/genome-builds.config'
import type { AcmgClassification } from '../../../shared/config/domain.config'
import type {
  GlobalAnnotationUpdates,
  PerCaseAnnotationUpdates,
  WindowAPI
} from '../../../shared/types/api'
import type { VariantAnnotation } from '../../../shared/types/database-entities'
import { storedValueConflict, type ExpectedValues } from '../../../shared/types/expected-values'
import { unwrapIpcResult, type IpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import { useApiService } from './useApiService'
import { AppStateKey } from './useAppState'
import {
  caseRow,
  clearAnnotationCache,
  globalRow,
  outdatedCount,
  readAnnotation,
  readCaseAnnotation,
  readGlobalAnnotation,
  resetAnnotationCache,
  type AnnotationRow,
  type AnnotationRowRef,
  type VariantCoords
} from './annotation-cache'
import { errorText, loadAnnotationRows, type LoadVariant } from './annotation-loads'
import { COMMENT_CHANGED, expectedOf, type SeenComments } from './useCommentDraft'
import { buildGetter, type UseAnnotationsOptions } from './annotation-scope'
import { lateMessage, NotSentError } from './annotation-messages'
import { OtherDatabaseError, WriteNotAnsweredError, writeAnnotations } from './annotation-writes'
import { isFromOtherDatabase } from '../utils/ipc-result'

export { AnnotationBuildKey, type UseAnnotationsOptions } from './annotation-scope'

export type AnnotationUpdates = GlobalAnnotationUpdates & PerCaseAnnotationUpdates

const NOT_SAVED = 'Annotation not saved. The change was reverted.'

/** The updates as they are stored. */
export function storedChange({ starred, ...rest }: AnnotationUpdates): AnnotationRow {
  const change: AnnotationRow & { user_name?: string } = { ...rest }
  delete change.user_name
  return starred === undefined ? change : { ...change, starred: starred ? 1 : 0 }
}

function send(
  api: WindowAPI,
  row: AnnotationRowRef,
  updates: AnnotationUpdates,
  expected: ExpectedValues | undefined
): Promise<IpcResult<AnnotationRow>> {
  if (row.kind === 'case') {
    return api.annotations.upsertPerCase(row.caseId, row.variantId, updates, expected)
  }
  const { chr, pos, ref, alt, build } = row
  return api.annotations.upsertGlobal(chr, pos, ref, alt, updates, build, expected)
}

export interface SaveOptions {
  logSource?: string
  /**
   * Runs before the save is sent, in its turn; a `NotSentError` calls it off.
   * Gives the values that the save may replace; without them it replaces any.
   */
  beforeSend?: () => Promise<ExpectedValues>
  /** What the user reads when the database holds another value: nothing was saved then. */
  onConflict?: (stored: AnnotationRow) => string
}

export type SaveAnnotation = (
  /** Null: a global annotation while the genome build is unknown. */
  row: AnnotationRowRef | null,
  updates: AnnotationUpdates,
  what: string,
  options?: SaveOptions
) => Promise<boolean>

/** Saves one row; resolves false when nothing was saved, after telling the user (#486). */
export function useAnnotationSaver(): SaveAnnotation {
  const { api } = useApiService()
  const appState = hasInjectionContext() ? inject(AppStateKey, null) : null
  return async (row, updates, what, { logSource = 'annotations', beforeSend, onConflict } = {}) => {
    if (api === undefined) return false
    let expected: ExpectedValues | undefined
    try {
      if (row === null) throw new Error('genome build unknown; global annotation not saved')
      if (row.kind === 'global' && !GENOME_BUILDS.some((b) => b.id === row.build)) {
        throw new NotSentError(BUILD_COPY.globalNotesNeedBuild)
      }
      await writeAnnotations(api, {
        rows: [row],
        change: storedChange(updates),
        send: async () => unwrapIpcResult(await send(api, row, updates, expected)),
        storedRow: (stored) => stored,
        beforeSend: async () => void (expected = await beforeSend?.()),
        onLate: (outcome) => appState?.showSnack(...lateMessage(outcome))
      })
      return true
    } catch (error) {
      const scope = row?.kind === 'case' ? '' : 'global '
      logService.error(`Failed to save ${scope}${what}: ` + errorText(error), logSource)
      if (isFromOtherDatabase(error)) return false // the view is gone
      const conflict = storedValueConflict(error)
      if (conflict !== null && onConflict !== undefined) {
        appState?.showSnack(onConflict(conflict.stored ?? {}), 'error')
        return false
      }
      const isExplained =
        error instanceof NotSentError ||
        error instanceof OtherDatabaseError ||
        error instanceof WriteNotAnsweredError
      appState?.showSnack(isExplained ? error.message : NOT_SAVED, 'error')
      return false
    }
  }
}

type Locus = [chr: string, pos: number, ref: string, alt: string]
const at = ([chr, pos, ref, alt]: Locus): VariantCoords => ({ chr, pos, ref, alt })

/** A per-case row to batch-load: coordinates plus its `variants.id`. */
export type CaseBatchVariant = LoadVariant & { id: number }

export interface ToggleStarOptions {
  /** The star the caller shows while the stored one is not loaded. */
  initialStarred?: boolean
  logSource?: string
}

/** Of a comment: refused when another one is stored than the user has seen. */
export const commentOptions = (
  field: 'global_comment' | 'per_case_comment',
  /** Without them the save replaces any comment. */
  seen: SeenComments | undefined
): SaveOptions =>
  seen === undefined
    ? {}
    : {
        beforeSend: async () => ({ [field]: expectedOf(seen) }),
        onConflict: () => COMMENT_CHANGED
      }

/** Case and global saves of one field each. */
function bindSaves(save: SaveAnnotation, build: () => string | null) {
  const inCase = (caseId: number, variantId: number, locus: Locus): AnnotationRowRef =>
    caseRow(caseId, variantId, at(locus))
  const everywhere = (locus: Locus): AnnotationRowRef | null => globalRow(build(), at(locus))

  function toggle(row: AnnotationRowRef | null, opts: ToggleStarOptions = {}): Promise<boolean> {
    const stored = row === null ? null : readAnnotation(row)
    const isStarred =
      stored?.starred === undefined ? opts.initialStarred === true : stored.starred === 1
    return save(row, { starred: !isStarred }, 'star', { logSource: opts.logSource })
  }

  return {
    toggleStar: (
      caseId: number,
      variantId: number,
      ...[chr, pos, ref, alt, opts]: [...Locus, ToggleStarOptions?]
    ) => toggle(inCase(caseId, variantId, [chr, pos, ref, alt]), opts),
    toggleGlobalStar: (...locus: Locus) => toggle(everywhere(locus)),

    upsertGlobalComment: (
      ...[chr, pos, ref, alt, text, seen]: [...Locus, string | null, SeenComments?]
    ) =>
      save(
        everywhere([chr, pos, ref, alt]),
        { global_comment: text },
        'comment',
        commentOptions('global_comment', seen)
      ),
    upsertPerCaseComment: (
      caseId: number,
      variantId: number,
      ...[chr, pos, ref, alt, text, seen]: [...Locus, string | null, SeenComments?]
    ) =>
      save(
        inCase(caseId, variantId, [chr, pos, ref, alt]),
        { per_case_comment: text },
        'comment',
        commentOptions('per_case_comment', seen)
      )
  }
}

export function useAnnotations(options: UseAnnotationsOptions = {}) {
  const { api } = useApiService()
  const build = buildGetter(options)
  const saves = bindSaves(useAnnotationSaver(), build)

  /** `null`: nothing stored; `undefined`: not loaded. */
  const getGlobalAnnotation = (...locus: Locus): VariantAnnotation | null | undefined =>
    readGlobalAnnotation(build(), at(locus))

  return {
    /** The genome build whose global annotations are read and saved here. */
    build,
    getCaseAnnotation: readCaseAnnotation,
    getGlobalAnnotation,
    isGlobalStarred: (...locus: Locus): boolean => getGlobalAnnotation(...locus)?.starred === 1,
    getGlobalAcmgClassification: (...locus: Locus): AcmgClassification | null =>
      getGlobalAnnotation(...locus)?.acmg_classification ?? null,
    getGlobalAcmgEvidence: (...locus: Locus): string | null =>
      getGlobalAnnotation(...locus)?.acmg_evidence ?? null,
    getGlobalComment: (...locus: Locus): string | null =>
      getGlobalAnnotation(...locus)?.global_comment ?? null,
    /** The case annotations of these rows, and their global ones once the build is known. */
    loadAnnotationsBatch: async (caseId: number, variants: CaseBatchVariant[]): Promise<void> =>
      void (await loadAnnotationRows(api, { caseId, build: build() }, variants)),
    loadGlobalAnnotationsBatch: async (variants: VariantCoords[]): Promise<void> =>
      void (await loadAnnotationRows(api, { caseId: null, build: build() }, variants)),
    /** Rises when loaded rows were changed elsewhere: load the shown ones again. */
    outdatedCount,
    clearCache: clearAnnotationCache,
    ...saves
  }
}

/** Empties the shared rows, for tests. */
export const _resetAnnotationsForTesting = resetAnnotationCache

export {
  ACMG_CLASSIFICATIONS,
  ACMG_COLORS,
  ACMG_ABBREV
} from '../../../shared/config/domain.config'
