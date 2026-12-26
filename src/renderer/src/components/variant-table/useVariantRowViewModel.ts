/**
 * Composable for precomputing variant row display state
 *
 * Builds a Map<variant.id, RowViewModel> from the current page's variants,
 * annotation cache, and link configuration. Template slots read from this map
 * by row id instead of calling per-cell functions on every render.
 *
 * Rows are keyed by `variant.id`, NOT by locus: one locus can appear on
 * several rows (different transcripts/genes/consequences), and a locus key
 * would collapse them onto a single cached row. So are case annotations;
 * global ones belong to the locus.
 *
 * This turns O(rows × columns × function calls) into O(rows) for annotation
 * and link lookups.
 */

import { computed, type Ref } from 'vue'
import type { AcmgClassification } from '../../../../shared/config/domain.config'
import type { Variant } from '../../../../shared/types/api'
import type { useAnnotations } from '../../composables/useAnnotations'

export interface RowViewModel {
  links: Record<string, string | null>
  isStarred: boolean
  isGlobalStarred: boolean
  acmgClassification: AcmgClassification | null
  globalAcmgClassification: AcmgClassification | null
  hasComment: boolean
  hasGlobalComment: boolean
}

export interface LinkConfig {
  id: string
  resolve: (item: Variant) => string | null
}

export type AnnotationReader = Pick<
  ReturnType<typeof useAnnotations>,
  'getCaseAnnotation' | 'getGlobalAnnotation'
>

const isFilled = (text: string | null | undefined): boolean => text != null && text !== ''

export function buildRowViewModels(
  variants: Variant[],
  annotations: AnnotationReader,
  linkConfig: Record<string, LinkConfig>,
  previous: Map<number, RowViewModel> = new Map()
): Map<number, RowViewModel> {
  const map = new Map<number, RowViewModel>()

  for (const v of variants) {
    const key = v.id
    const perCase = annotations.getCaseAnnotation(v.case_id, v.id)
    const global = annotations.getGlobalAnnotation(v.chr, v.pos, v.ref, v.alt)

    const links: Record<string, string | null> = {}
    for (const [column, config] of Object.entries(linkConfig)) {
      links[column] = config.resolve(v)
    }

    const nextModel: RowViewModel = {
      links,
      isStarred: perCase?.starred === 1,
      isGlobalStarred: global?.starred === 1,
      acmgClassification: perCase?.acmg_classification ?? null,
      globalAcmgClassification: global?.acmg_classification ?? null,
      hasComment: isFilled(perCase?.per_case_comment),
      hasGlobalComment: isFilled(global?.global_comment)
    }
    const previousModel = previous.get(key)

    if (
      previousModel &&
      previousModel.isStarred === nextModel.isStarred &&
      previousModel.isGlobalStarred === nextModel.isGlobalStarred &&
      previousModel.acmgClassification === nextModel.acmgClassification &&
      previousModel.globalAcmgClassification === nextModel.globalAcmgClassification &&
      previousModel.hasComment === nextModel.hasComment &&
      previousModel.hasGlobalComment === nextModel.hasGlobalComment &&
      sameLinks(previousModel.links, nextModel.links)
    ) {
      map.set(key, previousModel)
      continue
    }

    map.set(key, nextModel)
  }

  return map
}

function sameLinks(
  previousLinks: Record<string, string | null>,
  nextLinks: Record<string, string | null>
): boolean {
  const previousKeys = Object.keys(previousLinks)
  const nextKeys = Object.keys(nextLinks)
  if (previousKeys.length !== nextKeys.length) return false

  for (const key of nextKeys) {
    if (previousLinks[key] !== nextLinks[key]) {
      return false
    }
  }

  return true
}

export function useVariantRowViewModel(
  variants: Ref<Variant[]>,
  annotations: AnnotationReader,
  linkConfig: Ref<Record<string, LinkConfig>>
) {
  const rowViewModels = computed<Map<number, RowViewModel>>(
    (previous?: Map<number, RowViewModel>) =>
      buildRowViewModels(variants.value, annotations, linkConfig.value, previous)
  )

  function getViewModel(variantId: number): RowViewModel | undefined {
    return rowViewModels.value.get(variantId)
  }

  return { rowViewModels, getViewModel }
}
