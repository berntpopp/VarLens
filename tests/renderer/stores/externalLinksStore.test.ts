import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useExternalLinksStore } from '../../../src/renderer/src/stores/externalLinksStore'

const OLD_UCSC =
  'https://genome.ucsc.edu/cgi-bin/hgTracks?db={build_ucsc}&position={chr}%3A{pos_start}-{pos_end}'
const OLD_ENSEMBL =
  'https://grch37.ensembl.org/Homo_sapiens/Location/View?r={chr}:{pos_start}-{pos_end}'

function templateAfterLoading(id: 'ucsc' | 'ensembl', stored: string): string | undefined {
  localStorage.setItem(
    'varlens_external_links',
    JSON.stringify([
      {
        id,
        name: id === 'ucsc' ? 'UCSC' : 'Ensembl',
        urlTemplate: stored,
        column: id === 'ucsc' ? 'chr' : 'virtual',
        requiredFields: ['chr', 'pos'],
        enabled: false,
        isBuiltIn: true
      }
    ])
  )
  setActivePinia(createPinia())
  return useExternalLinksStore().links.find((l) => l.id === id)?.urlTemplate
}

describe('external links store — defaults and retired template migrations', () => {
  beforeEach(() => localStorage.clear())

  it('defaults fallback genomeBuild to GRCh38 and expands Ensembl domains cleanly', () => {
    setActivePinia(createPinia())
    const store = useExternalLinksStore()
    expect(store.genomeBuild).toBe('GRCh38')
    expect(store.links.find((l) => l.id === 'ensembl')?.urlTemplate).toBe(
      'https://{ensembl_host}/Homo_sapiens/Location/View?r={chr}:{pos_start}-{pos_end}'
    )
    expect(store.configuredDomains).toContain('www.ensembl.org')
    expect(store.configuredDomains).toContain('grch37.ensembl.org')
    expect(store.configuredDomains).not.toContain('x')
  })

  it('a stored retired UCSC default moves to {chr_ucsc}', () => {
    expect(templateAfterLoading('ucsc', OLD_UCSC)).toContain('position={chr_ucsc}')
  })

  it("a user's own edit of the UCSC template is kept", () => {
    const edited = 'https://genome.ucsc.edu/cgi-bin/hgTracks?db=hg38&position=chr{chr}'
    expect(templateAfterLoading('ucsc', edited)).toBe(edited)
  })

  it('a stored retired Ensembl default moves to {ensembl_host}', () => {
    expect(templateAfterLoading('ensembl', OLD_ENSEMBL)).toBe(
      'https://{ensembl_host}/Homo_sapiens/Location/View?r={chr}:{pos_start}-{pos_end}'
    )
  })

  it("a user's own edit of the Ensembl template is kept", () => {
    const edited = 'https://ensembl.org/Homo_sapiens/Location/View?r={chr}:{pos}-{pos}'
    expect(templateAfterLoading('ensembl', edited)).toBe(edited)
  })
})
