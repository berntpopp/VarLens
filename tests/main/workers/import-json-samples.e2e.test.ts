// @vitest-environment node
/**
 * A JSON export with several samples becomes one case per chosen sample, each
 * with its own variants and values, on SQLite and PostgreSQL alike.
 * PostgreSQL needs VARLENS_RUN_POSTGRES_E2E=1 and a reachable VARLENS_PG_URL.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  openPostgresImportTarget,
  openSqliteImportTarget,
  RUN_POSTGRES_E2E,
  type ImportTarget
} from './support/import-target'

/** What the mother and the child differ in; position 300 is the child's alone. */
const MOTHER = {
  gt: '0/1',
  qual: 11,
  hpo: 0.1,
  depth: 31,
  func: 'missense_variant',
  gene: 'GENE_M'
}
const CHILD = { gt: '1/1', qual: 99, hpo: 0.9, depth: 62, func: 'stop_gained', gene: 'GENE_C' }

type Values = typeof MOTHER
const objectVariant = (pos: number, v: Values): unknown => ({
  chr: '1',
  pos,
  ref: 'A',
  alt: 'T',
  gene_symbol: v.gene,
  gt_num: v.gt,
  qual: v.qual,
  func: v.func,
  hpo_sim_score: v.hpo,
  SampleDepth: v.depth
})
const objectExport = (samples: Array<[string, number[], Values]>): string =>
  `{"metadata":{},"samples":{${samples
    .map(
      ([name, positions, values]) =>
        `${JSON.stringify(name)}:${JSON.stringify({ variants: positions.map((pos) => objectVariant(pos, values)) })}`
    )
    .join(',')}}}`

/** Each case has its own dictionaries and its own column order. */
const columnarCase = (positions: number[], v: Values, reversed: boolean): unknown => {
  const columns: Array<[Record<string, unknown>, (pos: number) => unknown]> = [
    [{ id: 'Chr' }, () => '1'],
    [{ id: 'Pos' }, (pos) => pos],
    [{ id: 'Ref' }, () => 'A'],
    [{ id: 'Alt' }, () => 'T'],
    [{ id: 'Gene', type: 'dictionary', dataDictionary: { 1: v.gene } }, () => '1'],
    [{ id: 'Genotype' }, () => v.gt],
    [{ id: 'Qual' }, () => v.qual],
    [{ id: 'SampleDepth' }, () => v.depth],
    [{ id: 'Func' }, () => v.func],
    [{ id: 'HpoSimScore', type: 'dictionary', dataDictionary: { 1: v.hpo } }, () => '1']
  ]
  if (reversed) columns.reverse()
  return {
    header: columns.map(([header]) => header),
    data: positions.map((pos) => columns.map(([, value]) => value(pos)))
  }
}
const columnarExport = (samples: Array<[string, number[], Values]>): string =>
  JSON.stringify(
    Object.fromEntries(
      samples.map(([name, positions, values], i) => [
        name,
        columnarCase(positions, values, i % 2 === 1)
      ])
    )
  )

const textOf = (json: unknown): string => (typeof json === 'string' ? json : JSON.stringify(json))

const FAMILY: Array<[string, number[], Values]> = [
  ['Mother', [100, 200], MOTHER],
  ['Child', [100, 300], CHILD]
]

function contract(open: () => Promise<ImportTarget>): void {
  let target: ImportTarget
  beforeEach(async () => {
    target = await open()
  }, 60_000)
  afterEach(() => target.close())

  const stored = async (): Promise<unknown> =>
    (
      await target.query(
        `SELECT c.name, v.pos, v.gt_num, v.qual, v.func, v.gene_symbol, v.hpo_sim_score,
                v.info_json
         FROM variants v JOIN cases c ON c.id = v.case_id ORDER BY c.name, v.pos`
      )
    ).map((row) => [
      row.name,
      Number(row.pos),
      row.gt_num,
      Number(row.qual),
      row.func,
      row.gene_symbol,
      Number(row.hpo_sim_score),
      Number(/"SampleDepth":\s*"?(\d+)/.exec(textOf(row.info_json))?.[1])
    ])
  const row = (name: string, pos: number, v: Values): unknown => [
    name,
    pos,
    v.gt,
    v.qual,
    v.func,
    v.gene,
    v.hpo,
    v.depth
  ]
  const pick = (sample: string, caseName: string): never =>
    ({ file: 'family.json', sample, caseName }) as never

  it.each([
    ['object', objectExport],
    ['columnar', columnarExport]
  ])('gives every chosen sample of an %s export its own values', async (_format, build) => {
    const details = await target.batch({ 'family.json': build(FAMILY) }, 'skip', [
      pick('Mother', 'Case M'),
      pick('Child', 'Case C')
    ])
    expect(details).toEqual([
      expect.objectContaining({ status: 'success', caseName: 'Case M', variantCount: 2 }),
      expect.objectContaining({ status: 'success', caseName: 'Case C', variantCount: 2 })
    ])
    expect(details.map((detail) => detail.fileName)).toEqual([
      'family.json (Mother)',
      'family.json (Child)'
    ])
    expect(details.map((detail) => detail.warnings)).toEqual([undefined, undefined])
    expect(await stored()).toEqual([
      row('Case C', 100, CHILD),
      row('Case C', 300, CHILD),
      row('Case M', 100, MOTHER),
      row('Case M', 200, MOTHER)
    ])
    const files = await target.query('SELECT import_file_name FROM case_data_info')
    expect(files.map((file) => file.import_file_name)).toEqual(['family.json', 'family.json'])
  })

  it('skips or replaces the case of a sample like that of a file', async () => {
    const choice = [pick('Child', 'Case C')]
    await target.batch({ 'family.json': objectExport([['Child', [7], MOTHER]]) }, 'skip', choice)
    const [skipped] = await target.batch({ 'family.json': objectExport(FAMILY) }, 'skip', choice)
    expect(skipped.status).toBe('skipped')
    expect(await stored()).toEqual([row('Case C', 7, MOTHER)])
    const [replaced] = await target.batch(
      { 'family.json': objectExport(FAMILY) },
      'overwrite',
      choice
    )
    expect(replaced.status).toBe('success')
    expect(await stored()).toEqual([row('Case C', 100, CHILD), row('Case C', 300, CHILD)])
  })

  it('imports a sample without a name, and only that one', async () => {
    const content = objectExport([FAMILY[0], ['', [300], CHILD]])
    const [detail] = await target.batch({ 'family.json': content }, 'skip', [pick('', 'Nameless')])
    expect(detail).toMatchObject({ status: 'success', fileName: 'family.json (unnamed sample)' })
    expect(await stored()).toEqual([row('Nameless', 300, CHILD)])
  })

  it('refuses a name that two samples share, and imports the others', async () => {
    const content = objectExport([...FAMILY, ['Mother', [400], CHILD]])
    const details = await target.batch({ 'family.json': content }, 'skip', [
      pick('Mother', 'Case M'),
      pick('Child', 'Case C')
    ])
    expect(details.map((detail) => detail.status)).toEqual(['failed', 'success'])
    expect(details[0].error).toMatch(/names sample "Mother" more than once/)
    expect(await stored()).toEqual([row('Case C', 100, CHILD), row('Case C', 300, CHILD)])
  })
}

describe('JSON files with several samples (SQLite)', () => {
  contract(openSqliteImportTarget)
})
describe.skipIf(!RUN_POSTGRES_E2E)('JSON files with several samples (PostgreSQL)', () => {
  contract(openPostgresImportTarget)
})
