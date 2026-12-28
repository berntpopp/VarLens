// @vitest-environment node
/**
 * How source values that are missing, ambiguous or several at once are stored,
 * the same on both backends.
 * PostgreSQL needs VARLENS_RUN_POSTGRES_E2E=1 and a reachable VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  openPostgresImportTarget,
  openSqliteImportTarget,
  RUN_POSTGRES_E2E,
  type ImportTarget
} from './support/import-target'

const COLUMNS = '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n'
const vcf = (head: string[], ...rows: string[]): string =>
  ['##fileformat=VCFv4.2', ...head].join('\n') +
  '\n' +
  COLUMNS +
  rows.map((row) => row.split(' ').join('\t') + '\n').join('')
const info = (id: string, number: string): string =>
  `##INFO=<ID=${id},Number=${number},Type=Float,Description="x">`

const CSQ_HEAD =
  '##INFO=<ID=CSQ,Number=.,Type=String,Description="Consequence annotations from Ensembl VEP. ' +
  'Format: Allele|Consequence|IMPACT|SYMBOL|Feature|MANE_SELECT|gnomADe_AF|gnomADg_AF|CADD_PHRED|BIOTYPE">'

function contract(open: () => Promise<ImportTarget>): void {
  let target: ImportTarget
  beforeEach(async () => {
    target = await open()
  }, 60_000)
  afterEach(() => target.close())

  /** Import one file and return its variants in position and ALT order. */
  const variantsOf = async (
    name: string,
    content: string | Buffer
  ): Promise<Array<Record<string, unknown>>> => {
    const [detail] = await target.batch({ [name]: content })
    expect(detail).toMatchObject({ status: 'success' })
    const rows = await target.query('SELECT * FROM variants ORDER BY pos, alt')
    return rows.map((row) => ({
      ...row,
      pos: Number(row.pos),
      info: typeof row.info_json === 'string' ? JSON.parse(row.info_json) : row.info_json
    }))
  }

  it('stores missing numbers of a columnar export as NULL', async () => {
    const header = ['Chr', 'Pos', 'Ref', 'Alt', 'GnomadAF', 'CADDPhredScore', 'Qual'].map((id) => ({
      id
    }))
    const data = [
      ['1', 100, 'A', 'T', '', '.', ''],
      ['1', 200, 'A', 'T', '0.25', '21.5', '50'],
      ['1', 300, 'A', 'T', ['0.5'], 20, 'n/a']
    ]
    const rows = await variantsOf('P1.json', JSON.stringify({ P1: { header, data } }))
    expect(rows).toMatchObject([
      { pos: 100, gnomad_af: null, cadd: null },
      { pos: 200, gnomad_af: 0.25, cadd: 21.5 },
      { pos: 300, gnomad_af: 0.5, cadd: 20 }
    ])
    // The filters the text values broke: one hid the row, the other let it in.
    const matching = async (where: string): Promise<number[]> =>
      (await target.query(`SELECT pos FROM variants WHERE ${where} ORDER BY pos`)).map((row) =>
        Number(row.pos)
      )
    expect(await matching('gnomad_af IS NULL OR gnomad_af <= 0.01')).toEqual([100])
    expect(await matching('cadd >= 20')).toEqual([200, 300])
  })

  it.each([
    ['undeclared', []],
    ['Number=.', [info('gnomAD_AF', '.')]]
  ])('reads no frequency from one %s value for two ALTs', async (_what, head) => {
    const rows = await variantsOf(
      'P1.vcf',
      vcf(
        head,
        'chr1 100 . A G,T 50 PASS gnomAD_AF=0.3 GT 1/2',
        'chr1 200 . A G,T 50 PASS gnomAD_AF=0.3,0.001 GT 1/2',
        'chr1 300 . A G 50 PASS gnomAD_AF=0.3 GT 0/1'
      )
    )
    expect(rows.map((row) => [row.pos, row.alt, row.gnomad_af])).toEqual([
      [100, 'G', null],
      [100, 'T', null],
      [200, 'G', 0.3],
      [200, 'T', 0.001],
      [300, 'G', 0.3]
    ])
    expect(rows[1].info).toEqual({ gnomAD_AF: '0.3' }) // still there to look at
    expect(rows[2].info).toBeNull()
  })

  it.each([
    ['1', 'gnomAD_AF=0.3', [0.3, 0.3]], // declared to describe the whole record
    ['1', 'gnomAD_AF=0.3,0.001', [0.3, 0.001]], // declared wrongly: one per ALT all the same
    ['1', 'gnomAD_AF=0.3,0.2,0.001', [null, null]],
    ['A', 'gnomAD_AF=0.3,0.001', [0.3, 0.001]],
    ['R', 'gnomAD_AF=0.699,0.3,0.001', [0.3, 0.001]]
  ])('reads a frequency declared Number=%s per ALT', async (number, value, expected) => {
    const rows = await variantsOf(
      'P1.vcf',
      vcf([info('gnomAD_AF', number)], `chr1 100 . A G,T 50 PASS ${value} GT 1/2`)
    )
    expect(rows.map((row) => row.gnomad_af)).toEqual(expected)
  })

  it('reads a frequency per real allele next to gVCF and spanning-deletion alleles', async () => {
    const rows = await variantsOf(
      'P1.vcf',
      vcf(
        [info('CADD_PHRED', 'A')],
        'chr1 100 . A T,<NON_REF> 50 PASS gnomAD_AF=0.3;CADD_PHRED=21 GT 0/1',
        'chr1 200 . A T,<*> 50 PASS gnomAD_AF=0.3 GT 0/1',
        'chr1 300 . A *,G,T 50 PASS gnomAD_AF=0.3,0.001 GT 2/3',
        'chr1 400 . A *,G,T 50 PASS gnomAD_AF=.,0.3,0.001 GT 2/3',
        'chr1 500 . A *,G,T 50 PASS gnomAD_AF=0.3 GT 2/3'
      )
    )
    expect(rows.map((row) => [row.pos, row.alt, row.gnomad_af])).toEqual([
      [100, 'T', 0.3],
      [200, 'T', 0.3],
      [300, 'G', 0.3],
      [300, 'T', 0.001],
      [400, 'G', 0.3],
      [400, 'T', 0.001],
      [500, 'G', null],
      [500, 'T', null]
    ])
    expect(rows[0].cadd).toBe(21)
  })

  it('takes a frequency only when its joined values agree', async () => {
    // Exome | genome | CADD. `vep --custom` joins the records of overlapping alleles.
    const csq = (pos: number, af: string): string =>
      `chr1 ${pos} . A T 50 PASS CSQ=T|stop_gained|HIGH|GENE1|ENST1||${af}| GT 0/1`
    const content = vcf(
      [CSQ_HEAD],
      csq(100, '0.00001&0.35|0.00001'),
      csq(200, '0.2&0.20&.|0.0002'),
      csq(300, '0.00002|0.1&0.2'),
      csq(400, '.|0.1&0.2'),
      csq(500, '0.1x|0.0003'), // text that is no number leaves the question to the next source
      csq(600, '0.1x|')
    )
    const [detail] = await target.batch({ 'P1.vcf': content })
    expect(detail.warnings).toEqual([
      expect.stringMatching(/^2 gnomAD or CADD value\(s\) were left/),
      expect.stringMatching(/^1 value\(s\) of number columns/)
    ])
    const rows = await target.query('SELECT pos, gnomad_af, info_json FROM variants ORDER BY pos')
    expect(rows.map((row) => [Number(row.pos), row.gnomad_af])).toEqual([
      [100, null], // unclear, and the clear genome value does not stand in for it
      [200, 0.2],
      [300, 0.00002], // the exome value decides, whatever the genome one says
      [400, null],
      [500, 0.0003],
      [600, null]
    ])
    expect(JSON.stringify(rows[0].info_json)).toContain('0.00001&0.35')
  })

  it('does not take a frequency from INFO when the annotation is unclear', async () => {
    const [row] = await variantsOf(
      'P1.vcf',
      vcf(
        [CSQ_HEAD],
        'chr1 100 . A T 50 PASS gnomAD_AF=0.00001;' +
          'CSQ=T|stop_gained|HIGH|GENE1|ENST1||0.1&0.2|| GT 0/1'
      )
    )
    expect(row.gnomad_af).toBeNull()
    expect(row.info).toMatchObject({ gnomAD_AF: '0.00001', gnomADe_AF: '0.1&0.2' })
  })

  it('names each field whose values do not fit the alleles, once', async () => {
    const content = vcf(
      [info('gnomAD_AF', 'A'), info('MLEAF', 'A'), info('RFREQ', 'R')],
      'chr1 100 . A T,G 50 PASS gnomAD_AF=0.1,0.2;MLEAF=0.5,0.5;RFREQ=0.7,0.2,0.1 GT 1/2',
      'chr1 200 . A T,G 50 PASS gnomAD_AF=0.1;MLEAF=0.5,0.6 GT 1/2', // too few
      'chr1 300 . A T 50 PASS gnomAD_AF=0.3,0.4;RFREQ=0.7 GT 0/1', // too many, too few
      'chr1 400 . A T,* 50 PASS gnomAD_AF=0.4 GT 0/1', // `*` has no frequency of its own
      'chr1 500 . A T,G 50 PASS gnomAD_AF=. GT 1/2', // nothing is lost
      'chr1 600 . A T,G 50 PASS gnomAD_AF=0.1,0.2,0.3 GT 0/0' // not carried, not stored
    )
    const [detail] = await target.batch({ 'P1.vcf': content })
    const uneven = (detail.warnings ?? []).filter((text) => text.startsWith('INFO field'))
    expect(uneven).toEqual([
      expect.stringMatching(/^INFO field gnomAD_AF: 3 variants are .* first at (chr)?1:200\./),
      expect.stringMatching(/^INFO field RFREQ: 1 variant is .* first at (chr)?1:300\./)
    ])
    const rows = await target.query(
      'SELECT pos, alt, gnomad_af, info_json FROM variants ORDER BY pos, alt'
    )
    expect(rows.map((row) => [Number(row.pos), row.alt, row.gnomad_af])).toEqual([
      [100, 'G', 0.2],
      [100, 'T', 0.1],
      [200, 'G', null],
      [200, 'T', null], // never the only value there is, which may be the other ALT's
      [300, 'T', null],
      [400, 'T', 0.4],
      [500, 'G', null],
      [500, 'T', null]
    ])
    const json = (row: Record<string, unknown>): Record<string, unknown> =>
      typeof row.info_json === 'string' ? JSON.parse(row.info_json) : (row.info_json as never)
    expect(json(rows[2])).toMatchObject({ gnomAD_AF: '0.1', MLEAF: '0.6' })
    expect(json(rows[4])).toMatchObject({ gnomAD_AF: '0.3,0.4', RFREQ: '0.7' })
  })

  const HEADER = ['Chr', 'Pos', 'Ref', 'Alt', 'GnomadAF', 'CADDPhredScore', 'Qual'].map((id) => ({
    id
  }))
  const POPMAX = HEADER.map(({ id }) => ({ id: id === 'GnomadAF' ? 'GnomPMaxFiltAF' : id }))
  it.each([
    [
      'an object',
      {
        variants: [
          { chr: '1', pos: 100, ref: 'A', alt: 'T', gnomad_af: '0.00001&0.35', cadd: '12&31' },
          { chr: '1', pos: 200, ref: 'A', alt: 'T', gnomad_af: '0,01', cadd: '<20', qual: 'n/a' }
        ]
      },
      ['gnomad_af', 'cadd']
    ],
    [
      'a columnar',
      {
        P1: {
          header: HEADER,
          data: [
            ['1', 100, 'A', 'T', '0.00001&0.35', '12&31', 5],
            ['1', 200, 'A', 'T', '0,01', ['<20'], 'n/a']
          ]
        }
      },
      ['GnomadAF', 'CADDPhredScore']
    ],
    [
      'a columnar (popmax)',
      {
        P1: {
          header: POPMAX,
          data: [
            ['1', 100, 'A', 'T', '0.00001&0.35', '12&31', 5],
            ['1', 200, 'A', 'T', '0,01', ['<20'], 'n/a']
          ]
        }
      },
      ['GnomPMaxFiltAF', 'CADDPhredScore']
    ]
  ])('keeps the text of numbers it cannot read in %s export', async (_what, content, names) => {
    const [detail] = await target.batch({ 'P1.json': JSON.stringify(content) })
    expect(detail.warnings).toEqual([
      expect.stringMatching(/^1 gnomAD or CADD value\(s\) were left empty/),
      expect.stringMatching(/^2 value\(s\) of number columns .* are not numbers/)
    ])
    const rows = await target.query('SELECT gnomad_af, cadd, info_json FROM variants ORDER BY pos')
    expect(
      rows.map(({ info_json: info, ...row }) => ({
        ...row,
        info: typeof info === 'string' ? JSON.parse(info) : info
      }))
    ).toEqual([
      { gnomad_af: null, cadd: 31, info: { [names[0]]: '0.00001&0.35', [names[1]]: '12&31' } },
      { gnomad_af: null, cadd: null, info: { [names[0]]: '0,01', [names[1]]: '<20' } }
    ])
  })

  it('takes the highest of several joined CADD values and keeps them all', async () => {
    const [row] = await variantsOf(
      'P1.vcf',
      vcf(
        [CSQ_HEAD],
        'chr1 100 . A T 50 PASS ' +
          'CSQ=T|missense_variant|MODERATE|GENE1|ENST1||0.2|0.0002|12.5&31 GT 0/1'
      )
    )
    expect(row).toMatchObject({ gnomad_af: 0.2, cadd: 31 })
    expect(row.info).toMatchObject({
      gnomADg_AF: '0.0002',
      CADD_PHRED: '12.5&31'
    })
  })

  it('stores decimal GQ and DP rounded down', async () => {
    const rows = await variantsOf(
      'P1.vcf',
      vcf(
        [],
        'chr1 100 . A T 50 PASS . GT:GQ:DP 0/1:0.42:30.0',
        'chr1 200 . A T 50 PASS . GT:GQ:DP 0/1:19.99:1.2e2',
        'chr1 300 . A T 50 PASS . GT:GQ:DP 0/1:.:-1'
      )
    )
    const number = (value: unknown): number | null => (value === null ? null : Number(value))
    expect(rows.map((row) => [number(row.gq), number(row.dp)])).toEqual([
      [0, 30],
      [19, 120],
      [null, null]
    ])
  })

  it.each([
    ['CNVkit v0.9.10', '<DEL>', 'GT:GQ:CN:CNQ 0/1:12:1:35', 1, 35],
    ['PostprocessGermlineCNVCalls', '<DEL>,<DUP>', 'GT:CN:NP:QA:QS 2:3:8:20:77', 3, 77],
    ['ExomeDepth', '<DUP>', 'GT:CN 0/1:4', 4, null]
  ])('imports the calls of %s as CNVs with their copy number', async (source, alt, gt, cn, q) => {
    const [row, ...rest] = await variantsOf(
      'P1.vcf',
      vcf([`##source=${source}`], `chr1 1000 . N ${alt} . . END=90000 ${gt}`)
    )
    expect(rest).toEqual([])
    expect(row).toMatchObject({ variant_type: 'cnv' })
    const [cnv] = await target.query('SELECT copy_number, copy_number_quality FROM variant_cnv')
    expect(Number(cnv.copy_number)).toBe(cn)
    expect(cnv.copy_number_quality === null ? null : Number(cnv.copy_number_quality)).toBe(q)
  })

  it('reads genotypes with a leading phase (VCF 4.4)', async () => {
    const rows = await variantsOf(
      'P1.vcf',
      vcf(
        [],
        'chr1 100 . A T 50 PASS . GT /0/1',
        'chr1 200 . A T 50 PASS . GT |0|1',
        'chr1 300 . A T 50 PASS . GT |1/1',
        'chr1 400 . N <DEL> 50 PASS SVTYPE=DEL;END=500 GT /./.'
      )
    )
    expect(rows.map((row) => row.gt_num)).toEqual(['0/1', '0|1', '1/1', './.'])
  })

  it.each([
    ['a VCF', 'P1.vcf', vcf([], 'chr1 100 . A T 50 PASS . GT 0/1')],
    ['a JSON export', 'P1.json', '{"variants":[{"chr":"1","pos":100,"ref":"A","alt":"T"}]}']
  ])('reads %s that starts with a byte order mark', async (_what, name, content) => {
    expect(await variantsOf(name, '\ufeff' + content)).toHaveLength(1)
  })

  it.each([
    ['an empty file', 'P1.vcf', '', /the file is empty, or it is neither JSON nor a VCF/],
    ['a table', 'P1.vcf', 'chr\tpos\n1\t100\n', /neither JSON nor a VCF/],
    ['UTF-16 text', 'P1.vcf', Buffer.from('\ufeff##file', 'utf16le'), /UTF-16.*Save it as UTF-8/],
    ['UTF-16 JSON', 'P1.json', Buffer.from('\ufeff{"a":1}', 'utf16le'), /UTF-16.*Save it as UTF-8/]
  ])('says what is wrong with %s', async (_what, name, content, told) => {
    const [detail] = await target.batch({ [name]: content })
    expect(detail).toMatchObject({ status: 'failed' })
    expect(detail.error).toMatch(told)
  })

  describe('with a reference FASTA', () => {
    let dir: string
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'varlens-reference-'))
    })
    afterEach(() => {
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    })
    const useReference = (sequence: string): void => {
      const path = join(dir, 'ref.fa')
      writeFileSync(path, `>1\n${sequence}\n`)
      writeFileSync(`${path}.fai`, `1\t${sequence.length}\t3\t${sequence.length}\t61\n`)
      vi.stubEnv('VARLENS_REFERENCE_FASTA', path)
    }
    const FILES: Array<[string, string]> = [
      ['P1.vcf', vcf([], 'chr1 10 . AA A 50 PASS . GT 0/1')],
      ['P1.json', '{"variants":[{"chr":"1","pos":10,"ref":"AA","alt":"A"}]}']
    ]

    it.each(FILES)('left-aligns the indels of %s', async (name, content) => {
      useReference('CCCCCCGAAAAAAC')
      expect(await variantsOf(name, content)).toMatchObject([{ pos: 7, ref: 'GA', alt: 'G' }])
    })

    it.each(FILES)('leaves %s alone and says so on another build', async (name, content) => {
      useReference('CCCCCCCCGACCCC')
      const [detail] = await target.batch({ [name]: content })
      expect(detail.warnings).toEqual([
        expect.stringMatching(/^1 indel\(s\) were not left-aligned.*same genome build/)
      ])
      const rows = await target.query('SELECT pos, ref, alt FROM variants')
      expect(rows.map((row) => ({ ...row, pos: Number(row.pos) }))).toEqual([
        { pos: 10, ref: 'AA', alt: 'A' }
      ])
    })
  })

  it('reports the gene whose protein changes, not a MANE neighbour', async () => {
    const consequences = (...entries: string[]): string =>
      `chr1 100 . A T 50 PASS CSQ=${entries.join(',')} GT 0/1`
    const neighbour = 'T|downstream_gene_variant|MODIFIER|NEXTDOOR|ENST1|NM_1|||'
    const [row] = await variantsOf(
      'P1.vcf',
      vcf([CSQ_HEAD], consequences(neighbour, 'T|stop_gained|HIGH|HIT|ENST2||||'))
    )
    expect(row).toMatchObject({ gene_symbol: 'HIT', consequence: 'HIGH', func: 'stop_gained' })
  })

  it.each(['nonsense_mediated_decay', 'IG_V_gene', 'protein_coding_LoF', 'mRNA'])(
    'counts a %s transcript as one whose protein changes',
    async (biotype) => {
      const neighbour = 'T|upstream_gene_variant|MODIFIER|NEXTDOOR|ENST1|NM_1||||protein_coding'
      const change = `T|stop_gained|HIGH|HIT|ENST2|||||${biotype}`
      const [row] = await variantsOf(
        'P1.vcf',
        vcf([CSQ_HEAD], `chr1 100 . A T 50 PASS CSQ=${neighbour},${change} GT 0/1`)
      )
      expect(row).toMatchObject({ gene_symbol: 'HIT', consequence: 'HIGH' })
    }
  )

  it.each([
    // The variant lies in the MANE transcript: MANE decides, as documented.
    ['T|intron_variant|MODIFIER|MAIN|ENST1|NM_1|||', 'T|stop_gained|HIGH|OTHER|ENST2||||'],
    // Another transcript of the same gene is longer.
    ['T|downstream_gene_variant|MODIFIER|MAIN|ENST1|NM_1|||', 'T|stop_gained|HIGH|MAIN|ENST2||||'],
    // A splice site of a non-coding neighbour (NBR2 next to BRCA1) changes no protein.
    [
      'T|upstream_gene_variant|MODIFIER|MAIN|ENST1|NM_1||||protein_coding',
      'T|splice_donor_variant|HIGH|LNC|ENST2|||||lncRNA'
    ],
    // Nothing changes a protein: a promoter variant belongs to its gene.
    [
      'T|upstream_gene_variant|MODIFIER|MAIN|ENST1|NM_1|||',
      'T|non_coding_transcript_exon_variant|MODIFIER|LNC|ENST2||||'
    ]
  ])('keeps the MANE transcript of %s', async (mane, other) => {
    const [row] = await variantsOf(
      'P1.vcf',
      vcf([CSQ_HEAD], `chr1 100 . A T 50 PASS CSQ=${mane},${other} GT 0/1`)
    )
    expect(row).toMatchObject({ gene_symbol: 'MAIN', transcript: 'ENST1' })
  })
}

describe.skipIf(process.env.VARLENS_POSTGRES_ONLY === '1')('imported values on SQLite', () =>
  contract(openSqliteImportTarget)
)
describe.skipIf(!RUN_POSTGRES_E2E)('imported values on PostgreSQL', () =>
  contract(openPostgresImportTarget)
)
