/**
 * One question asked the way each screen asks it must select the same variants
 * everywhere: case table, shortlist, case export, cohort table, cohort export
 * and gene burden, on both backends. The filters are built by the renderer's
 * own serialisers and parsers; everything below them is real (`AppBackend`).
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { APP_BACKENDS, runBurden, type AppBackend } from '../../utils/app-backends'
import { translateAst } from '../../../src/renderer/src/dsl/translator'
import {
  buildFilterIpcParams,
  buildVariantFilterFromState
} from '../../../src/renderer/src/utils/filters/filterSerialization'
import { parseDsl } from '../../../src/shared/dsl/parser'
import { createFilterState } from '../../../src/shared/filters/filterDefaults'
import { unwrapIpcResult } from '../../../src/shared/types/errors'
import type { FilterState } from '../../../src/shared/types/filters'
import type { ValidatedShortlistConfig } from '../../../src/shared/types/ipc-schemas'

const COMPOUND = 'missense_variant&splice_region_variant'

/** `chr1:<pos>`, one gene each, in both cases. */
const VARIANTS = [
  { pos: 100, gene_symbol: 'GENEA', func: COMPOUND, consequence: 'MODERATE', gnomad_af: 0.2 },
  { pos: 200, gene_symbol: 'GENEB', func: 'stop_gained', consequence: 'HIGH', gnomad_af: 0 },
  { pos: 300, gene_symbol: 'GENEC', func: 'missense_variant', consequence: 'MODERATE' },
  { pos: 400, gene_symbol: null, func: 'splice_region_variant', consequence: 'LOW' },
  { pos: 500, gene_symbol: 'GENEE', func: null, consequence: 'MODIFIER', gnomad_af: '.' },
  {
    pos: 600,
    gene_symbol: 'GENEF',
    func: 'missense_variant_like',
    consequence: 'LOW',
    gnomad_af: ''
  }
].map((v) => ({ chr: 'chr1', ref: 'A', alt: 'G', gt_num: '0/1', ...v }))

interface Question {
  state?: Partial<FilterState>
  /** Impact chips of the toolbar. */
  chips?: string[]
  /** Search bar text in DSL syntax. */
  dsl?: string
  expected: number[]
  /** A line of the export's "Active Filters". */
  stated?: RegExp
}

const QUESTIONS: Record<string, Question> = {
  'consequence filter, one term of a compound value': {
    state: { funcs: ['splice_region_variant'] },
    expected: [100, 400],
    stated: /splice_region_variant/
  },
  'the compound value itself': { state: { funcs: [COMPOUND] }, expected: [100] },
  'impact chip': { chips: ['MODERATE'], expected: [100, 300], stated: /MODERATE/ },
  'impact chip and term together': {
    chips: ['MODERATE'],
    state: { funcs: ['splice_region_variant'] },
    expected: [100]
  },
  'func:=:': { dsl: 'func:=:missense_variant', expected: [100, 300], stated: /missense_variant/ },
  'func:!=:': { dsl: 'func:!=:missense_variant', expected: [200, 400, 600] },
  'gnomAD limit 0': {
    state: { maxGnomadAf: 0 },
    expected: [200, 300, 400, 500, 600],
    stated: /gnomad.*\b0\b/i
  },
  'NOT search': {
    state: { searchQuery: 'NOT GENEA' },
    expected: [200, 300, 400, 500, 600],
    stated: /NOT GENEA/
  },
  'quoted word': { state: { searchQuery: '"GENEA"' }, expected: [100] },
  'NOT with a quoted word': {
    state: { searchQuery: 'NOT "GENEA"' },
    expected: [200, 300, 400, 500, 600]
  },
  ...Object.fromEntries(
    ['„GENEA“', '“GENEA”', '«GENEA»', '»GENEA«', '‚GENEA‘', '‘GENEA’', '‹GENEA›'].flatMap(
      (quoted): Array<[string, Question]> => [
        [quoted, { state: { searchQuery: quoted }, expected: [100] }],
        [
          `NOT ${quoted}`,
          { state: { searchQuery: `NOT ${quoted}` }, expected: [200, 300, 400, 500, 600] }
        ]
      ]
    )
  ),
  'NOT with an apostrophe in the word': {
    state: { searchQuery: "NOT 5'GENEA" },
    expected: [100, 200, 300, 400, 500, 600]
  },
  'quoted position': {
    state: { searchQuery: 'NOT "chr1:100"' },
    expected: [200, 300, 400, 500, 600]
  },
  'gnomAD limit 0 and NOT search': {
    state: { maxGnomadAf: 0, searchQuery: 'NOT GENEB' },
    expected: [300, 400, 500, 600]
  }
}

function dslFilters(text: string | undefined): FilterState['columnFilters'] {
  if (text === undefined) return {}
  const { ast, errors } = parseDsl(text)
  expect(errors).toEqual([])
  return translateAst(ast!).columnFilters
}

const positions = (rows: Array<{ pos: number }>): number[] =>
  rows.map((row) => Number(row.pos)).sort((a, b) => a - b)
const exported = (rows: Array<Record<string, unknown>>): number[] =>
  positions(rows.map((row) => ({ pos: Number(row['Position']) })))
const text = (info: Record<string, unknown>): string =>
  Object.entries(info)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join('\n')

describe.each(APP_BACKENDS)('the same rows on every screen: %s', (_name, start) => {
  let app: AppBackend
  let dir: string
  let caseId: number
  let otherCase: number

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-app-filters-'))
    const file = join(dir, 'case.json')
    writeFileSync(file, JSON.stringify({ samples: { S1: { variants: VARIANTS } } }))
    app = await start()
    caseId = (await app.importFile(file, 'A')).caseId
    otherCase = (await app.importFile(file, 'B')).caseId
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each(Object.entries(QUESTIONS))('%s', async (_question, q) => {
    const state = createFilterState({ ...q.state, columnFilters: dslFilters(q.dsl) })
    const filters = buildVariantFilterFromState(state, q.chips ?? [])
    const params = buildFilterIpcParams({
      ...state,
      consequences: [...(q.chips ?? []), ...state.consequences]
    })

    const table = unwrapIpcResult(await app.api.variants.query(caseId, filters, 0, 100))
    expect(positions(table.data), 'case table').toEqual(q.expected)
    expect(table.total_count).toBe(q.expected.length)

    const cohort = unwrapIpcResult(await app.api.cohort.getVariants({ ...params, limit: 100 }))
    expect(positions(cohort.data), 'cohort table').toEqual(q.expected)

    const caseFile = await app.exportCase(caseId, filters)
    expect(exported(caseFile.rows), 'case export').toEqual(q.expected)
    const cohortFile = await app.exportCohort(params)
    expect(exported(cohortFile.rows), 'cohort export').toEqual(q.expected)
    if (q.stated !== undefined) {
      expect(text(caseFile.info), 'case export header').toMatch(q.stated)
      expect(text(cohortFile.info), 'cohort export header').toMatch(q.stated)
    }

    const adHocConfig: ValidatedShortlistConfig = {
      baseFilters: {
        ...state,
        consequences: params.consequences ?? []
      } as ValidatedShortlistConfig['baseFilters'],
      topN: 50,
      rankConfig: { weights: { impact: 1, pathogenicity: 0, rarity: 0, clinvar: 0, phenotype: 0 } }
    }
    const ranked = unwrapIpcResult(await app.api.variants.shortlist({ caseId, adHocConfig }))
    expect(positions(ranked.rows as never), 'shortlist').toEqual(q.expected)

    // The burden panel has no text search.
    if (state.searchQuery !== '') return
    const burden = await runBurden(app, [caseId], [otherCase], { ...params })
    const genes = VARIANTS.filter((v) => v.gene_symbol !== null && q.expected.includes(v.pos))
    expect(burden.results.map((r) => r.gene_symbol).sort(), 'gene burden').toEqual(
      genes.map((v) => v.gene_symbol)
    )
  })
})
