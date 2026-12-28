import { beforeEach, describe, expect, it } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  buildLinkOutDefs,
  buildLinkResolvers,
  resolveRowLinks,
  useLinkResolvers
} from '../../../src/renderer/src/composables/useLinkResolvers'
import { AnnotationBuildKey } from '../../../src/renderer/src/composables/annotation-scope'
import {
  useExternalLinksStore,
  type ExternalLinkConfig
} from '../../../src/renderer/src/stores/externalLinksStore'
import { useVariantLinks } from '../../../src/renderer/src/composables/useVariantLinks'

const link = (over: Partial<ExternalLinkConfig>): ExternalLinkConfig => ({
  id: 'x',
  name: 'X',
  urlTemplate: 'https://x.test/{chr}-{pos}',
  column: 'virtual',
  requiredFields: ['chr', 'pos'],
  enabled: true,
  isBuiltIn: false,
  ...over
})

const row = { chr: '7', pos: 117559590, ref: 'A', alt: 'G', gene_symbol: 'CFTR' }

describe('shared link resolvers (case / cohort / shortlist)', () => {
  it('resolves column links under the column key and link-outs under _link_<id>', () => {
    const resolvers = buildLinkResolvers(
      [
        link({ id: 'ucsc', column: 'chr' }),
        link({
          id: 'mylab',
          name: 'My Lab',
          urlTemplate: 'https://lab.test/{gene}',
          requiredFields: ['gene']
        })
      ],
      'GRCh38'
    )
    expect(resolveRowLinks(row, resolvers)).toEqual({
      chr: 'https://x.test/7-117559590',
      _link_mylab: 'https://lab.test/CFTR'
    })
  })

  it('yields null when a required field is missing', () => {
    const resolvers = buildLinkResolvers([link({ requiredFields: ['gene'] })], 'GRCh38')
    expect(resolveRowLinks({ ...row, gene_symbol: null }, resolvers)._link_x).toBeNull()
  })

  it('lists only virtual links for the Links column, custom links included', () => {
    const defs = buildLinkOutDefs([
      link({ id: 'ucsc', column: 'chr' }),
      link({ id: 'varsome', name: 'VarSome' }),
      link({ id: 'c1', name: 'My Lab DB' })
    ])
    expect(defs).toEqual([
      { key: '_link_varsome', name: 'VarSome', abbreviation: 'VS' },
      { key: '_link_c1', name: 'My Lab DB', abbreviation: 'ML' }
    ])
  })

  it('prefers per-row item.genome_build over fallbackBuild for cohort rows', () => {
    const resolvers = buildLinkResolvers(
      [
        link({
          id: 'gnomad',
          column: 'pos',
          urlTemplate:
            'https://gnomad.broadinstitute.org/variant/{chr}-{pos}-{ref}-{alt}?dataset={dataset_gnomad}',
          requiredFields: ['chr', 'pos', 'ref', 'alt']
        }),
        link({
          id: 'ensembl',
          column: 'virtual',
          urlTemplate:
            'https://{ensembl_host}/Homo_sapiens/Location/View?r={chr}:{pos_start}-{pos_end}',
          requiredFields: ['chr', 'pos']
        })
      ],
      'GRCh38'
    )

    const grch37Row = { ...row, genome_build: 'GRCh37' }
    expect(resolveRowLinks(grch37Row, resolvers)).toEqual({
      pos: 'https://gnomad.broadinstitute.org/variant/7-117559590-A-G?dataset=gnomad_r2_1',
      _link_ensembl: 'https://grch37.ensembl.org/Homo_sapiens/Location/View?r=7:117559565-117559615'
    })

    const noBuildRow = { ...row, genome_build: null }
    expect(resolveRowLinks(noBuildRow, resolvers).pos).toContain('dataset=gnomad_r4')
  })

  it('resolves {mim_number} from both Variant.omim_mim_number and CohortVariant.omim_id', () => {
    const resolvers = buildLinkResolvers(
      [
        link({
          id: 'omim',
          urlTemplate: 'https://omim.org/entry/{mim_number}',
          requiredFields: ['mim_number']
        })
      ],
      'GRCh38'
    )
    expect(resolveRowLinks({ ...row, omim_mim_number: '602421' }, resolvers)._link_omim).toBe(
      'https://omim.org/entry/602421'
    )
    expect(resolveRowLinks({ ...row, omim_id: '602421' }, resolvers)._link_omim).toBe(
      'https://omim.org/entry/602421'
    )
    expect(resolveRowLinks({ ...row, omim_mim_number: null }, resolvers)._link_omim).toBeNull()
  })
})

describe('useLinkResolvers — AnnotationBuildKey reactivity', () => {
  beforeEach(() => localStorage.clear())

  function mountWithBuild(initialBuild: string | null) {
    const pinia = createPinia()
    setActivePinia(pinia)
    const buildRef = ref<string | null>(initialBuild)
    let result!: ReturnType<typeof useLinkResolvers>
    let variantLinks!: ReturnType<typeof useVariantLinks>

    const Host = defineComponent({
      setup() {
        result = useLinkResolvers()
        variantLinks = useVariantLinks()
        return () => h('div')
      }
    })

    const wrapper = mount(Host, {
      global: {
        plugins: [pinia],
        provide: { [AnnotationBuildKey as symbol]: () => buildRef.value }
      }
    })
    return {
      buildRef,
      result,
      variantLinks,
      store: useExternalLinksStore(),
      unmount: () => wrapper.unmount()
    }
  }

  it('reads AnnotationBuildKey and updates reactively when case build resolves', () => {
    const ctx = mountWithBuild(null)
    try {
      ctx.store.setGenomeBuild('GRCh37')
      // Unknown build falls back to store setting (GRCh37)
      expect(resolveRowLinks(row, ctx.result.resolvers.value).pos).toContain('dataset=gnomad_r2_1')
      expect(resolveRowLinks(row, ctx.result.resolvers.value).chr).toContain('db=hg19')
      expect(resolveRowLinks(row, ctx.result.resolvers.value)._link_ensembl).toContain(
        'https://grch37.ensembl.org/'
      )

      // Async caseBuildsQuery resolves to GRCh38
      ctx.buildRef.value = 'GRCh38'
      expect(resolveRowLinks(row, ctx.result.resolvers.value).pos).toContain('dataset=gnomad_r4')
      expect(resolveRowLinks(row, ctx.result.resolvers.value).chr).toContain('db=hg38')
      expect(resolveRowLinks(row, ctx.result.resolvers.value)._link_ensembl).toContain(
        'https://www.ensembl.org/'
      )

      // Switch to a GRCh37 case while fallback is GRCh38
      ctx.store.setGenomeBuild('GRCh38')
      ctx.buildRef.value = 'GRCh37'
      expect(resolveRowLinks(row, ctx.result.resolvers.value).pos).toContain('dataset=gnomad_r2_1')
      expect(resolveRowLinks(row, ctx.result.resolvers.value).chr).toContain('db=hg19')
      expect(resolveRowLinks(row, ctx.result.resolvers.value)._link_ensembl).toContain(
        'https://grch37.ensembl.org/'
      )

      // useVariantLinks.resolveLink also honors injected build and explicit override
      expect(ctx.variantLinks.resolveLink('gnomad', row)).toContain('dataset=gnomad_r2_1')
      expect(ctx.variantLinks.resolveLink('gnomad', row, 'GRCh38')).toContain('dataset=gnomad_r4')
    } finally {
      ctx.unmount()
    }
  })
})
