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
import { unwrapIpcResult, type IpcResult } from '../../../shared/types/errors'
import { logService } from '../services/LogService'
import { useApiService } from './useApiService'
import { AppStateKey } from './useAppState'
import {
  caseRow,
  clearAnnotationCache,
  globalRow,
  readAnnotation,
  readCaseAnnotation,
  readGlobalAnnotation,
  resetAnnotationCache,
  type AnnotationRow,
  type AnnotationRowRef,
  type VariantCoords
} from './annotation-cache'
import { errorText, loadAnnotationRows, type LoadVariant } from './annotation-loads'
import { buildGetter, type UseAnnotationsOptions } from './annotation-scope'
import { WriteNotAnsweredError, writeAnnotations } from './annotation-writes'

export { AnnotationBuildKey, type UseAnnotationsOptions } from './annotation-scope'

export type AnnotationUpdates = GlobalAnnotationUpdates & PerCaseAnnotationUpdates

const NOT_SAVED = 'Annotation not saved. The change was reverted.'

/** A global note of a case whose build the user still has to confirm. */
class UnconfirmedBuildError extends Error {}

/** The updates as they are stored. */
export function storedChange({ starred, ...rest }: AnnotationUpdates): AnnotationRow {
  const change: AnnotationRow & { user_name?: string } = { ...rest }
  delete change.user_name
  return starred === undefined ? change : { ...change, starred: starred ? 1 : 0 }
}

function send(
  api: WindowAPI,
  row: AnnotationRowRef,
  updates: AnnotationUpdates
): Promise<IpcResult<AnnotationRow>> {
  if (row.kind === 'case') {
    return api.annotations.upsertPerCase(row.caseId, row.variantId, updates)
  }
  const { chr, pos, ref, alt, build } = row
  return api.annotations.upsertGlobal(chr, pos, ref, alt, updates, build)
}

export type SaveAnnotation = (
  /** Null: a global annotation while the genome build is unknown. */
  row: AnnotationRowRef | null,
  updates: AnnotationUpdates,
  what: string,
  logSource?: string
) => Promise<boolean>

/** Saves one row; resolves false when nothing was saved, after telling the user (#486). */
export function useAnnotationSaver(): SaveAnnotation {
  const { api } = useApiService()
  const appState = hasInjectionContext() ? inject(AppStateKey, null) : null
  return async (row, updates, what, logSource = 'annotations') => {
    if (api === undefined) return false
    try {
      if (row === null) throw new Error('genome build unknown; global annotation not saved')
      if (row.kind === 'global' && !GENOME_BUILDS.some((b) => b.id === row.build)) {
        throw new UnconfirmedBuildError(BUILD_COPY.globalNotesNeedBuild)
      }
      await writeAnnotations(api, {
        rows: [row],
        change: storedChange(updates),
        send: async () => unwrapIpcResult(await send(api, row, updates)),
        storedRow: (stored) => stored
      })
      return true
    } catch (error) {
      const scope = row?.kind === 'case' ? '' : 'global '
      logService.error(`Failed to save ${scope}${what}: ` + errorText(error), logSource)
      const isExplained =
        error instanceof UnconfirmedBuildError || error instanceof WriteNotAnsweredError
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

/** Case and global saves of one field each. */
function bindSaves(save: SaveAnnotation, build: () => string | null) {
  const inCase = (caseId: number, variantId: number, locus: Locus): AnnotationRowRef =>
    caseRow(caseId, variantId, at(locus))
  const everywhere = (locus: Locus): AnnotationRowRef | null => globalRow(build(), at(locus))

  function toggle(row: AnnotationRowRef | null, opts: ToggleStarOptions = {}): Promise<boolean> {
    const stored = row === null ? null : readAnnotation(row)
    const isStarred =
      stored?.starred === undefined ? opts.initialStarred === true : stored.starred === 1
    return save(row, { starred: !isStarred }, 'star', opts.logSource)
  }
  const comment = 'comment'

  return {
    toggleStar: (
      caseId: number,
      variantId: number,
      ...[chr, pos, ref, alt, opts]: [...Locus, ToggleStarOptions?]
    ) => toggle(inCase(caseId, variantId, [chr, pos, ref, alt]), opts),
    toggleGlobalStar: (...locus: Locus) => toggle(everywhere(locus)),

    upsertGlobalComment: (...[chr, pos, ref, alt, text]: [...Locus, string | null]) =>
      save(everywhere([chr, pos, ref, alt]), { global_comment: text }, comment),
    upsertPerCaseComment: (
      caseId: number,
      variantId: number,
      ...[chr, pos, ref, alt, text]: [...Locus, string | null]
    ) => save(inCase(caseId, variantId, [chr, pos, ref, alt]), { per_case_comment: text }, comment)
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
