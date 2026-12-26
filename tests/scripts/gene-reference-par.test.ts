// @vitest-environment node
import { resolve } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterAll, describe, expect, it } from 'vitest'
import { moveParGenesToX } from '../../scripts/gene-reference-par'
import { GeneReferenceDb } from '../../src/main/database/GeneReferenceDb'
import { loadGeneIntervals } from '../../src/main/services/reference/gene-intervals'
import { resolvePanelGeneRegions } from '../../src/shared/filters/panel-intervals'
import { PAR_REGIONS } from '../../src/shared/utils/par-regions'

const GENE_REF = resolve(__dirname, '../../resources/gene_reference.db')

interface Row {
  symbol: string
  chromosome: string
  start_pos: number
  end_pos: number
}

describe('pseudoautosomal genes of the shipped gene reference', () => {
  const db = new Database(GENE_REF, { readonly: true })
  afterAll(() => db.close())

  const rows = (assembly: string, chromosome: string): Row[] =>
    db
      .prepare(
        `SELECT g.symbol, c.chromosome, c.start_pos, c.end_pos
         FROM gene_coordinates c JOIN genes g USING (hgnc_id)
         WHERE c.assembly = ? AND c.chromosome = ? ORDER BY c.start_pos`
      )
      .all(assembly, chromosome) as Row[]

  it.each(['GRCh38', 'GRCh37'] as const)('places no %s PAR gene on chrY', (assembly) => {
    const onY = rows(assembly, 'Y').filter((g) =>
      PAR_REGIONS[assembly].Y.some((r) => g.start_pos >= r.start && g.end_pos <= r.end)
    )
    expect(onY.map((g) => g.symbol)).toEqual([])
  })

  // Ensembl release 116, chrX. VAMP7 checks the PAR2 offset, SHOX and CRLF2 PAR1.
  it.each([
    ['SHOX', 624344, 659411],
    ['CRLF2', 1190490, 1212723],
    ['VAMP7', 155881227, 155943769]
  ])('has the Ensembl chrX position of %s on GRCh38', (symbol, start, end) => {
    expect(rows('GRCh38', 'X').find((g) => g.symbol === symbol)).toMatchObject({
      start_pos: start,
      end_pos: end
    })
  })

  it('keeps the gene order of GRCh37 chrX in both PARs', () => {
    const order37 = rows('GRCh37', 'X').map((g) => g.symbol)
    const par38 = rows('GRCh38', 'X')
      .filter((g) => PAR_REGIONS.GRCh38.X.some((r) => g.start_pos >= r.start && g.end_pos <= r.end))
      .map((g) => g.symbol)
      .filter((symbol) => order37.includes(symbol))
    expect(par38.length).toBeGreaterThan(30)
    expect(order37.filter((symbol) => par38.includes(symbol))).toEqual(par38)
  })

  it('leaves genes of the male-specific region on chrY', () => {
    const y = rows('GRCh38', 'Y').map((g) => g.symbol)
    // XGY2 starts inside PAR1 but its unique part is on Y only.
    expect(y).toEqual(expect.arrayContaining(['SRY', 'ZFY', 'DAZ1', 'TBL1Y', 'XGY2']))
  })

  it('gives a SHOX panel a chrX region and a chrX deletion its genes', () => {
    const ref = new GeneReferenceDb(db)
    const regions = resolvePanelGeneRegions(['HGNC:10853'], 'GRCh38', 0, (ids, build) =>
      ref.getCoordinatesForGenes(ids, build)
    )
    expect(regions).toEqual([expect.objectContaining({ chr: 'chrX', start: 624344, end: 659411 })])
    const genes = loadGeneIntervals(GENE_REF, 'GRCh38').overlapping('chrX', 500_000, 1_250_000)
    expect(genes.filter((g) => g.coding).map((g) => g.symbol)).toEqual(['SHOX', 'CRLF2'])
  })
})

describe('moveParGenesToX', () => {
  it('moves only genes wholly inside a PAR, with the offset of their assembly', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE gene_coordinates (hgnc_id TEXT, assembly TEXT, chromosome TEXT,
      start_pos INTEGER, end_pos INTEGER)`)
    const insert = db.prepare('INSERT INTO gene_coordinates VALUES (?, ?, ?, ?, ?)')
    insert.run('par1-38', 'GRCh38', 'Y', 624344, 659411)
    insert.run('par2-38', 'GRCh38', 'Y', 57067747, 57130289)
    insert.run('par1-37', 'GRCh37', 'Y', 535079, 570146)
    insert.run('msy', 'GRCh38', 'Y', 2786855, 2787682)
    insert.run('boundary', 'GRCh38', 'Y', 2752083, 2854641)
    insert.run('x', 'GRCh38', 'X', 624344, 659411)

    expect(moveParGenesToX(db)).toBe(3)
    expect(moveParGenesToX(db)).toBe(0)
    expect(db.prepare('SELECT * FROM gene_coordinates').raw().all()).toEqual([
      ['par1-38', 'GRCh38', 'X', 624344, 659411],
      ['par2-38', 'GRCh38', 'X', 155881227, 155943769],
      ['par1-37', 'GRCh37', 'X', 585079, 620146],
      ['msy', 'GRCh38', 'Y', 2786855, 2787682],
      ['boundary', 'GRCh38', 'Y', 2752083, 2854641],
      ['x', 'GRCh38', 'X', 624344, 659411]
    ])
    db.close()
  })
})
