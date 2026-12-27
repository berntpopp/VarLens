/**
 * `list-reads.ts` says which changes can add, remove or reorder the rows of a
 * list. Here it is held against the databases: every filter field, special list
 * and column of both views is asked before and after every kind of change. A
 * list that differs must name the kind, and a kind that is named must be seen.
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { APP_BACKENDS, type AppBackend } from '../../utils/app-backends'
import { GENES_TO_PHENOTYPE, HP_JSON, PHENOTYPE_HPOA, T } from '../../shared/phenotype/hpo-fixture'
import { buildHpoSimilarityDb } from '../../../src/main/services/phenotype/hpo-similarity-db'
import {
  BASE_FILTERABLE_COLUMNS,
  resolveSortColumn
} from '../../../src/main/database/variant-filter/sortable-columns'
import { baseHeaders as COHORT_COLUMNS } from '../../../src/renderer/src/components/cohort/useCohortColumns'
import { getHeadersForType } from '../../../src/renderer/src/components/variant-table/columns'
import {
  COLUMN_READS,
  FIELD_READS,
  readsChange,
  readsOf,
  type ListRequest,
  type Read
} from '../../../src/renderer/src/composables/list-reads'
import {
  buildFilterIpcParams,
  buildVariantFilterFromState
} from '../../../src/renderer/src/utils/filters/filterSerialization'
import { HPO_DATA_CONFIG } from '../../../src/shared/config/hpo-data.config'
import { FILTER_COLUMNS } from '../../../src/shared/dsl/column-registry'
import { COHORT_SUMMARY_FILTER_COLUMNS } from '../../../src/shared/filters/cohort-column-filter-keys'
import { createFilterState } from '../../../src/shared/filters/filterDefaults'
import type { AnnotationChangeEvent } from '../../../src/shared/types/annotation-events'
import { unwrapIpcResult } from '../../../src/shared/types/errors'
import type { FilterState } from '../../../src/shared/types/filters'
import {
  CohortSearchParamsSchema,
  VariantFilterPartialSchema
} from '../../../src/shared/types/ipc-schemas'

const PAGING = new Set(['limit', 'offset', 'cursor', 'sort_by', 'sort_order', '_count_needed'])

type Filters = Omit<Required<FilterState>, 'shortlist'> // of a ranking preset, no filter
/** Another value for every filter of the panel: a new one without a line here is a type error. */
const SET_FILTERS: { [K in keyof Filters]: Filters[K] } = {
  geneSymbol: 'GENE1',
  searchQuery: 'GENE1',
  consequences: ['HIGH'],
  funcs: ['stop_gained'],
  clinvars: ['Pathogenic'],
  maxGnomadAf: 0.5,
  minCadd: 1,
  minCarriers: 2,
  starredOnly: true,
  hasCommentOnly: true,
  unreviewedHotOnly: true,
  acmgClassifications: ['Pathogenic'],
  tagIds: [1],
  annotationScope: 'all',
  activePanelIds: [1],
  panelPaddingBp: 10,
  maxInternalAf: 0.5,
  maxCarriers: 3,
  inheritanceModes: ['de_novo'],
  analysisGroupId: 1,
  considerPhasing: true,
  deNovoMinGq: 1,
  deNovoMinDp: 1,
  deNovoMinAb: 0.1,
  deNovoMaxParentAb: 0.1,
  columnFilters: { gene_symbol: { operator: '=', value: 'GENE1' } }
}

describe('every field and column has an entry', () => {
  it('of the requests both backends accept', () => {
    const fields = [
      ...Object.keys(VariantFilterPartialSchema.shape),
      ...Object.keys(CohortSearchParamsSchema.shape)
    ].filter((field) => !PAGING.has(field))
    expect(fields.filter((field) => !Object.hasOwn(FIELD_READS, field))).toEqual([])
  })

  it('of the requests both views build', () => {
    const state = createFilterState(SET_FILTERS)
    const fields = [
      ...Object.keys(buildVariantFilterFromState(state, [])),
      ...Object.keys(buildFilterIpcParams(state))
    ]
    expect(fields.length).toBeGreaterThan(20)
    expect(fields.filter((field) => !Object.hasOwn(FIELD_READS, field))).toEqual([])
  })

  it('of the columns to sort or filter by', () => {
    const headers = [
      ...COHORT_COLUMNS,
      ...(['snv', 'indel', 'sv', 'cnv', 'str'] as const).flatMap((type) => getHeadersForType(type))
    ]
    const keys = [
      ...headers.filter(({ sortable }) => sortable !== false).map(({ key }) => key),
      ...Object.keys(BASE_FILTERABLE_COLUMNS),
      ...Object.keys(COHORT_SUMMARY_FILTER_COLUMNS),
      // The shortlist is computed anew for any transcript or phenotype.
      ...FILTER_COLUMNS.filter((column) => column.shortlistOnly !== true).map(({ key }) => key)
    ]
    // Imported once, never changed: `sv.support` and the like.
    const isExtension = (key: string): boolean => resolveSortColumn(key)?.isExtension === true
    expect(keys.filter((key) => !isExtension(key) && !Object.hasOwn(COLUMN_READS, key))).toEqual([])
  })
})

const variant = (chr: string, pos: number, gene: string, more: Record<string, unknown> = {}) => ({
  chr,
  pos,
  ref: 'A',
  alt: 'G',
  gt_num: '0/1',
  gene_symbol: gene,
  consequence: 'HIGH',
  func: 'stop_gained',
  transcript: `NM_${pos}`,
  cdna: `c.${pos}A>G`,
  aa_change: `p.${pos}`,
  hpo_sim_score: pos / 1000,
  moi: 'AD',
  ...more
})
const CASES = {
  child: [
    variant('chr1', 100, 'GENE1'),
    variant('chr1', 150, 'GENE1'),
    variant('chr1', 200, 'GENE2', { gt_num: '1/1' }),
    variant('chr1', 250, 'GENE2'),
    variant('chr1', 300, 'GENE4'),
    variant('chr1', 350, 'GENE5'),
    variant('chr2', 178600000, 'TTN'),
    variant('chr17', 43100000, 'BRCA1'),
    variant('chrX', 50000000, 'GENEX', { gt_num: '1/1' })
  ],
  mother: [variant('chr1', 100, 'GENE1'), variant('chr1', 200, 'GENE2')],
  father: [variant('chr1', 150, 'GENE1'), variant('chr1', 200, 'GENE2')]
}
const NEW_CASE = [variant('chr1', 300, 'GENE4'), variant('chr1', 350, 'GENE5')]

type Question = [field: string, request: ListRequest, sort?: { key: string }]
interface Change {
  kind: Read
  isGlobal?: boolean
  apply: () => Promise<unknown>
}

describe.each(APP_BACKENDS)('list-reads and the database: %s', (_name, start) => {
  let app: AppBackend
  let dir: string
  const ids = { child: 0, mother: 0, father: 0, tag: 0, family: 0, panel: 0 }
  let rowAt: Map<number, number>
  let previousHpo: string | undefined

  const importCase = async (name: string, variants: unknown[]): Promise<number> => {
    const file = join(dir, `${name}.json`)
    writeFileSync(file, JSON.stringify({ samples: { [name]: { variants } } }))
    return (await app.importFile(file, name)).caseId
  }
  const settled = async (): Promise<void> => {
    await vi.waitFor(
      async () =>
        expect(unwrapIpcResult(await app.api.cohort.getSummaryStatus()).is_stale).toBe(false),
      { timeout: 20_000, interval: 50 }
    )
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-list-reads-'))
    previousHpo = process.env[HPO_DATA_CONFIG.envPath]
    const hpo = join(dir, 'hpo.db')
    buildHpoSimilarityDb(
      { ontology: HP_JSON, annotations: PHENOTYPE_HPOA, genes: GENES_TO_PHENOTYPE },
      { release: 'v2026-09-01', sha256: {} },
      hpo
    )
    process.env[HPO_DATA_CONFIG.envPath] = hpo
    app = await start()
    const { api } = app
    for (const name of ['child', 'mother', 'father'] as const) {
      ids[name] = await importCase(name, CASES[name])
    }
    const { data } = unwrapIpcResult(await api.variants.query(ids.child, {}, 0, 50))
    rowAt = new Map(data.map(({ pos, id }) => [Number(pos), id]))
    ids.tag = unwrapIpcResult(await api.tags.create('check', '#112233')).id
    ids.panel = unwrapIpcResult(await api.panels.create({ name: 'panel' })).id
    unwrapIpcResult(
      await api.panels.setGenes(ids.panel, [{ hgncId: 'HGNC:1100', symbol: 'BRCA1' }])
    )
    ids.family = unwrapIpcResult(
      await api.analysisGroups.create({ name: 'family', groupType: 'family' })
    ).id
    const members = [
      [ids.child, 'proband', 'affected'],
      [ids.father, 'father', 'unaffected']
    ] as const
    for (const [caseId, role, affectedStatus] of members) {
      unwrapIpcResult(
        await api.analysisGroups.addMember({ groupId: ids.family, caseId, role, affectedStatus })
      )
    }
    unwrapIpcResult(await api.caseMetadata.assignHpoTerm(ids.child, T.D, 'd'))
    await settled()
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    if (previousHpo === undefined) delete process.env[HPO_DATA_CONFIG.envPath]
    else process.env[HPO_DATA_CONFIG.envPath] = previousHpo
    rmSync(dir, { recursive: true, force: true })
  })

  const columns = (keys: string[]): Question[] =>
    keys.map((key): Question => [`sort:${key}`, {}, { key }])
  const columnFilter = (key: string, value: string | number): Question => [
    `column:${key}`,
    { column_filters: { [key]: { operator: typeof value === 'number' ? '>=' : '=', value } } }
  ]
  const shared = (): Question[] => [
    ['gene_symbol', { gene_symbol: 'GENE1' }],
    ['consequences', { consequences: ['HIGH'] }],
    ['funcs', { funcs: ['stop_gained'] }],
    ['clinvars', { clinvars: ['Pathogenic'] }],
    ['gnomad_af_max', { gnomad_af_max: 0.5 }],
    ['cadd_min', { cadd_min: 1 }],
    ['tag_ids', { tag_ids: [ids.tag] }],
    ['starred_only', { starred_only: true }],
    ['starred_only', { starred_only: true, annotation_scope: 'all' }],
    ['has_comment', { has_comment: true }],
    ['has_comment', { has_comment: true, annotation_scope: 'all' }],
    ['acmg_classifications', { acmg_classifications: ['Pathogenic'] }],
    ['acmg_classifications', { acmg_classifications: ['Pathogenic'], annotation_scope: 'all' }],
    ['active_panel_ids', { active_panel_ids: [ids.panel], panel_padding_bp: 0 }],
    ...(
      [
        'homozygous',
        'heterozygous',
        'x_hemizygous',
        'candidate_compound_het',
        'de_novo',
        'autosomal_recessive',
        'compound_het',
        'autosomal_dominant',
        'x_recessive',
        'x_dominant'
      ] as const
    ).map((mode): Question => [
      'inheritance_modes',
      { inheritance_modes: [mode], analysis_group_id: ids.family }
    ]),
    ...Object.entries({
      gene_symbol: 'GENE1',
      transcript: 'NM_100',
      consequence: 'HIGH',
      func: 'stop_gained',
      cdna: 'c.100A>G',
      aa_change: 'p.100'
    }).map(([key, value]) => columnFilter(key, value)),
    columnFilter('phenotype_score', 0.0001)
  ]
  const caseQuestions = (): Question[] => [
    ...shared(),
    ['consequence', { consequence: 'HIGH' }],
    ['search_query', { search_query: 'GENE1' }],
    ['max_internal_af', { max_internal_af: 0.5 }],
    ['carrier_count_max', { carrier_count_max: 1 }],
    columnFilter('hpo_sim_score', 0.2),
    columnFilter('moi', 'ZZ'),
    ...columns(
      Object.keys(COLUMN_READS).filter(
        (key) => resolveSortColumn(key) !== null && !resolveSortColumn(key)?.isExtension
      )
    )
  ]
  const cohortQuestions = (): Question[] => [
    ...shared(),
    ['search_term', { search_term: 'GENEX' }],
    ['unreviewed_hot', { unreviewed_hot: true }],
    ['carrier_count_min', { carrier_count_min: 2 }],
    ['carrier_count_max', { carrier_count_max: 1 }],
    ['max_internal_af', { max_internal_af: 0.5 }],
    columnFilter('acmg_best', 'Pathogenic'),
    columnFilter('acmg', 'Pathogenic'),
    ...columns(COHORT_COLUMNS.filter(({ sortable }) => sortable).map(({ key }) => key))
  ]

  /** With a sort: in both directions, as a row can be the first already. */
  async function ask(view: 'case' | 'cohort', [, request, sort]: Question): Promise<string[]> {
    const rows: string[] = []
    for (const order of sort === undefined ? [undefined] : (['asc', 'desc'] as const)) {
      const key = sort?.key ?? ''
      const { data } = unwrapIpcResult(
        view === 'case'
          ? await app.api.variants.query(
              ids.child,
              request as never,
              0,
              50,
              order && [{ key, order }]
            )
          : await app.api.cohort.getVariants({
              ...(request as object),
              ...(order && { sort_by: key, sort_order: order }),
              limit: 100
            })
      )
      rows.push(...data.map(({ chr, pos }) => `${chr}:${pos}`))
    }
    return rows
  }

  it('a list that differs after a change names it, and only such kinds are named', async () => {
    const { api } = app
    const child = (updates: Parameters<typeof api.annotations.upsertPerCase>[2], pos: number) =>
      api.annotations.upsertPerCase(ids.child, rowAt.get(pos)!, updates).then(unwrapIpcResult)
    const everywhere = (updates: Parameters<typeof api.annotations.upsertGlobal>[4], pos: number) =>
      api.annotations.upsertGlobal('chr1', pos, 'A', 'G', updates, 'GRCh38').then(unwrapIpcResult)
    const changes: Change[] = [
      { kind: 'star', apply: () => child({ starred: true }, 300) },
      { kind: 'star', isGlobal: true, apply: () => everywhere({ starred: true }, 200) },
      { kind: 'comment', apply: () => child({ per_case_comment: 'a' }, 350) },
      { kind: 'comment', isGlobal: true, apply: () => everywhere({ global_comment: 'a' }, 250) },
      { kind: 'acmg', apply: () => child({ acmg_classification: 'Pathogenic' }, 178600000) },
      {
        kind: 'acmg',
        isGlobal: true,
        apply: () => everywhere({ acmg_classification: 'Pathogenic' }, 150)
      },
      {
        kind: 'tag',
        apply: async () =>
          unwrapIpcResult(await api.tags.assignVariantTag(ids.child, rowAt.get(43100000)!, ids.tag))
      },
      { kind: 'tag-list', apply: async () => unwrapIpcResult(await api.tags.delete(ids.tag)) },
      {
        kind: 'panels',
        apply: async () =>
          unwrapIpcResult(
            await api.panels.setGenes(ids.panel, [{ hgncId: 'HGNC:12403', symbol: 'TTN' }])
          )
      },
      {
        kind: 'families',
        apply: async () =>
          unwrapIpcResult(
            await api.analysisGroups.addMember({
              groupId: ids.family,
              caseId: ids.mother,
              role: 'mother',
              affectedStatus: 'unaffected'
            })
          )
      },
      {
        kind: 'sex',
        apply: async () =>
          unwrapIpcResult(await api.caseMetadata.upsert(ids.child, { sex: 'male' }))
      },
      {
        kind: 'hpo',
        apply: async () => {
          unwrapIpcResult(await api.caseMetadata.removeHpoTerm(ids.child, T.D))
          unwrapIpcResult(await api.caseMetadata.assignHpoTerm(ids.child, T.E, 'e'))
        }
      },
      {
        kind: 'transcript',
        apply: async () => {
          for (const pos of [100, 50000000]) {
            unwrapIpcResult(
              await api.transcripts.insertAndSwitch(rowAt.get(pos)!, {
                transcript_id: 'ZZ_9',
                gene_symbol: 'ZZZ9',
                consequence: 'LOW',
                func: 'synonymous_variant',
                cdna: 'z.9',
                aa_change: 'z.9',
                hpo_sim_score: 0.5,
                moi: 'ZZ',
                is_selected: 1
              })
            )
          }
        }
      },
      { kind: 'stored', apply: () => importCase('new', NEW_CASE) }
    ]
    const views = { case: caseQuestions(), cohort: cohortQuestions() }
    const answers = async (): Promise<Map<string, string[]>> => {
      const all = new Map<string, string[]>()
      for (const view of ['case', 'cohort'] as const) {
        for (const [i, question] of views[view].entries()) {
          all.set(`${view} ${i}`, await ask(view, question))
        }
      }
      return all
    }
    /** The cohort's scores are computed in the background once a list was asked for. */
    const scored = async (): Promise<Map<string, string[]>> => {
      await settled()
      await answers()
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      return answers()
    }

    const unnamed: string[] = []
    const seen = new Set<string>()
    let before = await scored()
    for (const { kind, isGlobal = false, apply } of changes) {
      await apply()
      const after = await scored()
      for (const view of ['case', 'cohort'] as const) {
        for (const [i, [field, request, sort]] of views[view].entries()) {
          const key = `${view} ${i}`
          if (JSON.stringify(before.get(key)) === JSON.stringify(after.get(key))) continue
          // A new case has rows of its own there: the list follows the summary event.
          if (view === 'cohort' && kind === 'stored') continue
          const reads = readsOf(request, sort === undefined ? [] : [sort])
          const event = { kind, ...(isGlobal ? { global: {} } : {}) } as AnnotationChangeEvent
          const isNamed = isGlobal
            ? readsChange(reads, event, view === 'cohort' || request.annotation_scope === 'all')
            : reads.has(kind)
          if (!isNamed) {
            unnamed.push(`${view} ${field} ${JSON.stringify(request)}: ${kind} ${isGlobal}`)
          }
          seen.add(`${field}: ${kind}`)
        }
      }
      before = after
    }
    expect(unnamed).toEqual([])

    const named = new Set<string>()
    for (const [field, request, sort] of [...views.case, ...views.cohort]) {
      for (const read of readsOf(request, sort === undefined ? [] : [sort])) {
        named.add(`${field}: ${read}`)
      }
    }
    // Only the cohort lists these figures, and it follows the summary event.
    const isCohortOnly = (line: string): boolean =>
      /^(sort:)?(carrier_count(_min)?|cohort_frequency|het_count): stored$/.test(line)
    expect([...named].filter((line) => !seen.has(line) && !isCohortOnly(line))).toEqual([])
  }, 300_000)
})
