// @vitest-environment node
/**
 * The end an import stores for a variant whose file gives none (#744), the same
 * for VCF and JSON files and on both backends.
 * PostgreSQL needs VARLENS_RUN_POSTGRES_E2E=1 and a reachable VARLENS_PG_URL.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  openPostgresImportTarget,
  openSqliteImportTarget,
  RUN_POSTGRES_E2E,
  type ImportTarget
} from './support/import-target'

const HEADER = ['Chr', 'Pos', 'Ref', 'Alt'].map((id) => ({ id }))
/** pos, ref, alt → end. The anchor base of a deletion counts, as in the VCF END. */
const VARIANTS: Array<[number, string, string, number | null]> = [
  [100, 'A', 'T', null],
  [200, 'A', 'ACC', null],
  [300, 'ACCCCCCCCCC', 'A', 310],
  [400, 'ACG', 'TTT', 402]
]
const vcf = (...rows: string[]): string =>
  '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n' +
  rows.map((row) => row.split(' ').join('\t') + '\n').join('')

function contract(open: () => Promise<ImportTarget>): void {
  let target: ImportTarget
  beforeEach(async () => {
    target = await open()
  }, 60_000)
  afterEach(() => target.close())
  const ends = async (): Promise<unknown[]> =>
    (await target.query('SELECT pos, ref, alt, end_pos FROM variants ORDER BY pos')).map((row) => [
      Number(row.pos),
      row.ref,
      row.alt,
      row.end_pos === null ? null : Number(row.end_pos)
    ])

  it.each([
    [
      'VCF',
      'P1.vcf',
      vcf(...VARIANTS.map(([p, r, a]) => `chr1 ${p} . ${r} ${a} 50 PASS . GT 0/1`))
    ],
    [
      'object JSON',
      'P1.json',
      JSON.stringify({ variants: VARIANTS.map(([pos, ref, alt]) => ({ chr: '1', pos, ref, alt })) })
    ],
    [
      'columnar JSON',
      'P1.json',
      JSON.stringify({ P1: { header: HEADER, data: VARIANTS.map((v) => ['1', ...v.slice(0, 3)]) } })
    ]
  ])('%s: the last base REF covers', async (_format, name, content) => {
    await target.batch({ [name]: content })
    expect(await ends()).toEqual(VARIANTS)
    const summary = await target.query('SELECT pos, end_pos FROM cohort_variant_summary')
    expect(summary.map((row) => row.end_pos ?? null).filter((end) => end !== null)).toHaveLength(2)
  })

  it('takes the end after trimming, a given END, and none from a symbolic allele', async () => {
    await target.batch({
      'P1.vcf': vcf(
        'chr1 100 . ACCT ACT 50 PASS . GT 0/1', // AC>A at 100
        'chr1 5000 . N <DEL> 50 PASS SVTYPE=DEL;END=9000 GT 0/1',
        'chr1 6000 . NNN <DUP> 50 PASS SVTYPE=DUP;SVLEN=700 GT 0/1'
      )
    })
    expect(await ends()).toEqual([
      [100, 'AC', 'A', 101],
      [5000, 'N', '<DEL>', 9000],
      [6000, 'NNN', '<DUP>', null]
    ])
  })
}

describe('imported end positions on SQLite', () => contract(openSqliteImportTarget))
describe.skipIf(!RUN_POSTGRES_E2E)('imported end positions on PostgreSQL', () =>
  contract(openPostgresImportTarget)
)
