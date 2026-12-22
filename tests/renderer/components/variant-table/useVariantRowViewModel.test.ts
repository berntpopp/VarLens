import { describe, it, expect } from 'vitest'
import {
  buildRowViewModels,
  type AnnotationReader
} from '../../../../src/renderer/src/components/variant-table/useVariantRowViewModel'
import type { Variant } from '../../../../src/main/database/types'

/** Annotations of case 1: by variant id, and global ones by position. */
const reader = (
  perCase: Record<number, object> = {},
  global: Record<number, object> = {}
): AnnotationReader => ({
  getCaseAnnotation: ((_caseId: number, id: number) => perCase[id]) as never,
  getGlobalAnnotation: ((_chr: string, pos: number) => global[pos]) as never
})
const ANNOTATED = reader(
  { 100: { starred: 1, acmg_classification: 'LP', per_case_comment: 'test' } },
  { 100: { starred: 0, acmg_classification: 'VUS', global_comment: '' } }
)

describe('buildRowViewModels', () => {
  const makeVariant = (
    chr: string,
    pos: number,
    ref: string,
    alt: string,
    overrides: Partial<Variant> = {}
  ): Variant =>
    ({
      id: pos,
      chr,
      pos,
      ref,
      alt,
      gene_symbol: 'BRCA1',
      clinvar: 'Pathogenic',
      ...overrides
    }) as unknown as Variant

  it('should precompute annotation flags', () => {
    const variants = [makeVariant('1', 100, 'A', 'T')]

    const result = buildRowViewModels(variants, ANNOTATED, {})

    const vm = result.get(100)
    expect(vm).toBeDefined()
    expect(vm!.isStarred).toBe(true)
    expect(vm!.isGlobalStarred).toBe(false)
    expect(vm!.acmgClassification).toBe('LP')
    expect(vm!.globalAcmgClassification).toBe('VUS')
    expect(vm!.hasComment).toBe(true)
    expect(vm!.hasGlobalComment).toBe(false)
  })

  it('should handle missing annotations gracefully', () => {
    const variants = [makeVariant('1', 200, 'G', 'C')]
    const result = buildRowViewModels(variants, reader(), {})

    const vm = result.get(200)
    expect(vm).toBeDefined()
    expect(vm!.isStarred).toBe(false)
    expect(vm!.acmgClassification).toBeNull()
    expect(vm!.hasComment).toBe(false)
  })

  it('should precompute link URLs from link config', () => {
    const variants = [makeVariant('1', 100, 'A', 'T')]
    const linkConfig = {
      chr: { id: 'ucsc', resolve: (item: Variant) => `https://ucsc.edu/${item.chr}:${item.pos}` },
      gene_symbol: {
        id: 'omim',
        resolve: (item: Variant) =>
          item.gene_symbol ? `https://omim.org/${item.gene_symbol}` : null
      }
    }

    const result = buildRowViewModels(variants, reader(), linkConfig)

    const vm = result.get(100)
    expect(vm!.links.chr).toBe('https://ucsc.edu/1:100')
    expect(vm!.links.gene_symbol).toBe('https://omim.org/BRCA1')
  })

  it('reuses an existing row view model when the derived state is unchanged', () => {
    const variants = [makeVariant('1', 100, 'A', 'T')]
    const previous = buildRowViewModels(variants, ANNOTATED, {})

    const next = buildRowViewModels(variants, ANNOTATED, {}, previous)

    expect(next.get(100)).toBe(previous.get(100))
  })

  it('keys view models by variant id so same-locus rows with different annotations stay distinct', () => {
    const variants = [
      makeVariant('1', 100, 'A', 'T', { id: 1, gene_symbol: 'GENE_A' } as Partial<Variant>),
      makeVariant('1', 100, 'A', 'T', { id: 2, gene_symbol: 'GENE_B' } as Partial<Variant>)
    ]
    const linkConfig = {
      gene_symbol: {
        id: 'omim',
        resolve: (item: Variant) => `https://omim.org/${String(item.gene_symbol)}`
      }
    }
    const annotations = reader({ 1: { starred: 1 } }, { 100: { starred: 1 } })

    const result = buildRowViewModels(variants, annotations, linkConfig)

    expect(result.size).toBe(2)
    expect(result.get(1)!.links.gene_symbol).toBe('https://omim.org/GENE_A')
    expect(result.get(2)!.links.gene_symbol).toBe('https://omim.org/GENE_B')
    // A case star belongs to its row, a global one to the locus.
    expect([1, 2].map((id) => result.get(id)!.isStarred)).toEqual([true, false])
    expect([1, 2].map((id) => result.get(id)!.isGlobalStarred)).toEqual([true, true])
  })
})
