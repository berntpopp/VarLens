// @vitest-environment node
/**
 * A file that yields no variants (wrong file, no genotypes, header only) must
 * never replace an existing case, and must never look like a plain success.
 * Neither must a file of which only a part (one sample, some rows) came in.
 * PostgreSQL needs VARLENS_RUN_POSTGRES_E2E=1 and a reachable VARLENS_PG_URL.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  openPostgresImportTarget,
  openSqliteImportTarget,
  RUN_POSTGRES_E2E,
  type ImportTarget
} from './support/import-target'

const VCF_HEAD = '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n'
const GOOD = VCF_HEAD + 'chr1\t100\t.\tA\tT\t50\tPASS\t.\tGT\t0/1\n'

/** Files without one usable row, and what the user is told about each. */
const EMPTY: Array<{ what: string; name: string; content: string; told: RegExp }> = [
  {
    what: 'a VCF without rows',
    name: 'P1.vcf',
    content: VCF_HEAD,
    told: /No variants were imported: the file contains no variant rows/
  },
  {
    what: 'a VCF without GT',
    name: 'P1.vcf',
    content:
      VCF_HEAD +
      'chr1\t100\t.\tA\tT\t50\tPASS\t.\tDP\t30\n' +
      'chr1\t200\t.\tA\tT\t50\tPASS\t.\tDP\t31\n',
    told: /2 rows skipped \(Row has no GT genotype for the selected sample\)/
  },
  {
    what: 'a VCF in which the sample carries no ALT allele',
    name: 'P1.vcf',
    content: VCF_HEAD + 'chr1\t100\t.\tA\tT\t50\tPASS\t.\tGT\t0/0\n',
    told: /1 row without an ALT allele for the selected sample/
  },
  {
    what: 'a VCF with only unreadable rows',
    name: 'P1.vcf',
    content: VCF_HEAD + 'chr1\tx\t.\tA\tT\t50\tPASS\t.\tGT\t0/1\n',
    told: /1 row skipped \(invalid POS "x"/
  },
  {
    what: 'a JSON export without variants',
    name: 'P1.json',
    content: '{"variants":[]}',
    told: /the file contains no variant rows/
  }
]

function contract(open: () => Promise<ImportTarget>): void {
  let target: ImportTarget
  beforeEach(async () => {
    target = await open()
  }, 60_000)
  afterEach(() => target.close())

  const stored = async (): Promise<unknown> => ({
    cases: (await target.query('SELECT name, variant_count FROM cases')).map((row) => ({
      name: row.name,
      count: Number(row.variant_count)
    })),
    positions: (await target.query('SELECT pos FROM variants')).map((row) => Number(row.pos))
  })
  const PREVIOUS = { cases: [{ name: 'P1', count: 1 }], positions: [100] }

  it.each(EMPTY)('does not overwrite a case with $what', async ({ name, content, told }) => {
    await target.batch({ 'P1.vcf': GOOD })
    const [detail] = await target.batch({ [name]: content }, 'overwrite')
    expect(detail.status).toBe('failed')
    expect(detail.error).toMatch(/Case "P1" was not overwritten and is unchanged\./)
    expect(detail.error).toMatch(told)
    expect(await stored()).toEqual(PREVIOUS)
  })

  it.each(EMPTY)('warns when a new case comes from $what', async ({ name, content, told }) => {
    const [detail] = await target.batch({ [name]: content })
    expect(detail).toMatchObject({ status: 'success', variantCount: 0 })
    expect(detail.warnings).toEqual([expect.stringMatching(told)])
    expect(await stored()).toEqual({ cases: [{ name: 'P1', count: 0 }], positions: [] })
  })

  it('reports the rows left out of a partly readable file, and no blank lines', async () => {
    const bad = 'chr1\tx\t.\tA\tT\t50\tPASS\t.\tGT\t0/1\n'
    const [detail] = await target.batch({ 'P1.vcf': GOOD + bad + '\n\n' })
    expect(detail).toMatchObject({ status: 'success', variantCount: 1 })
    expect(detail.warnings).toEqual([expect.stringMatching(/^1 row skipped, not imported \(/)])
  })

  it.each([
    [
      'an object export',
      'P1.json',
      JSON.stringify({
        metadata: {},
        samples: Object.fromEntries(
          ['S1', 'S2', 'S3'].map((name, i) => [
            name,
            { variants: [{ chr: '1', pos: 100 + i, ref: 'A', alt: 'T' }] }
          ])
        )
      })
    ],
    [
      'a columnar export',
      'P1.json',
      JSON.stringify(
        Object.fromEntries(
          ['S1', 'S2', 'S3'].map((name, i) => [
            name,
            {
              header: ['Chr', 'Pos', 'Ref', 'Alt'].map((id) => ({ id })),
              data: [['1', 100 + i, 'A', 'T']]
            }
          ])
        )
      )
    ],
    ['a VCF', 'P1.vcf', GOOD.replace('\tS1\n', '\tS1\tS2\tS3\n').replace(/\n$/, '\t0/0\t0/1\n')]
  ])('says that only the first sample of %s was imported', async (_what, name, content) => {
    const [detail] = await target.batch({ [name]: content })
    expect(detail).toMatchObject({ status: 'success', variantCount: 1 })
    expect(detail.warnings).toEqual(['The file holds 3 samples; only "S1" was imported.'])
    expect(await stored()).toEqual(PREVIOUS)
  })

  it('says nothing about a clean file, even one that ends in blank lines', async () => {
    const [detail] = await target.batch({ 'P1.vcf': `${GOOD}\n\n` })
    expect(detail.warnings).toBeUndefined()
    const [replaced] = await target.batch({ 'P1.vcf': GOOD }, 'overwrite')
    expect(replaced).toMatchObject({ status: 'success', variantCount: 1 })
    expect(await stored()).toEqual(PREVIOUS)
  })
}

describe('imports that yield no variants', () => {
  describe('SQLite', () => contract(openSqliteImportTarget))
  describe.skipIf(!RUN_POSTGRES_E2E)('PostgreSQL (real instance)', () =>
    contract(openPostgresImportTarget)
  )
})
