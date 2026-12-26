/**
 * What the user reads for a file that cannot be imported, on its own and in a
 * batch. The file is at fault, so it is never "An unexpected error occurred"
 * (a 5xx on the web): only typed errors keep their text there.
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { APP_BACKENDS, type AppBackend } from '../../utils/app-backends'

const UNKNOWN_FORMAT =
  'Could not detect file format: the file is empty, or it is neither JSON nor a VCF ' +
  '(whose first line is ##fileformat=VCFv4.x)'
const NO_KEYS = 'Could not detect file format: no top-level keys found'
const NO_SAMPLE_ID = 'Could not extract sample ID from object format JSON'
const NO_SAMPLE = 'VCF has no #CHROM header line or no sample column'
const NOT_AN_ARRAY = 'Selected JSON import value must be an array'
const UTF16 = 'The file is UTF-16 text. Save it as UTF-8 and import it again.'
const NOT_JSON = 'Failed to parse the file. Please check the file format.'
const DAMAGED = 'The compressed file is damaged or incomplete. Copy or download it again.'
const TOO_LONG = 'The input contains a value that is too long to be stored.'
const UNSTORABLE = 'The input contains a character that cannot be stored. Remove it and try again.'

const VCF =
  '##fileformat=VCFv4.2\n' +
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n' +
  Array.from({ length: 2000 }, (_, i) => `chr1\t${i + 1}\t.\tA\tG\t50\tPASS\t.\tGT\t0/1\n`).join('')
const json = (value: unknown): string => JSON.stringify(value)

/** File name -> content, the text, and the parser's own one where the desktop batch shows it. */
const BAD_FILES: Record<string, [content: string | Buffer, text: string, raw?: string]> = {
  'empty.vcf': ['', UNKNOWN_FORMAT],
  'empty.vcf.gz': ['', UNKNOWN_FORMAT],
  'empty.json': ['', UNKNOWN_FORMAT],
  'text.vcf': ['hello', UNKNOWN_FORMAT],
  'spreadsheet.vcf': ['PK\x03\x04zz', UNKNOWN_FORMAT],
  'page.json': ['<html></html>', UNKNOWN_FORMAT],
  'vcf.json': [VCF, UNKNOWN_FORMAT],
  'empty-list.json': ['[]', NO_KEYS],
  'list.json': [json([{ chr: '1' }]), NO_KEYS],
  'string.json': ['"abc"', NO_KEYS],
  'empty-object.json': ['{}', NO_KEYS],
  'no-samples.json': [json({ samples: {} }), NO_SAMPLE_ID],
  'metadata-only.json': [json({ metadata: {} }), NO_SAMPLE_ID],
  'variants-object.json': [json({ variants: {} }), NOT_AN_ARRAY],
  'header-text.json': [json({ c: { header: 'x', data: [[1]] } }), NOT_AN_ARRAY],
  'null-row.json': [
    json({ c: { header: [{ id: 'Chr' }], data: [null] } }),
    'Row 1 is not a list of values'
  ],
  'short-row.json': [
    json({ c: { header: [{ id: 'Chr' }, { id: 'Pos' }], data: [[1]] } }),
    'Row 1 has 1 values but the header declares 2 columns'
  ],
  'cut-off.json': ['[{"chr":"1"', NOT_JSON, "Parser cannot parse input: expected ','"],
  'cut-off-key.json': ['{"vari', NOT_JSON, 'Parser has expected a string value'],
  'cut-off.vcf.gz': [gzipSync(VCF).subarray(0, 200), DAMAGED, 'unexpected end of file'],
  'no-chrom.vcf': [VCF.replace(/#CHROM.*\n/, ''), NO_SAMPLE],
  'no-sample.vcf': [VCF.replace('\tFORMAT\tS1', ''), NO_SAMPLE],
  'header-only.vcf': ['##fileformat=VCFv4.2\n', NO_SAMPLE],
  'utf16.vcf': [Buffer.from(`\ufeff${VCF}`, 'utf16le'), UTF16],
  'utf16.json': [Buffer.from('\ufeff{"variants":[]}', 'utf16le'), UTF16]
}

/** Gene symbols that PostgreSQL cannot store; SQLite does. */
const UNSTORABLE_GENES: Array<[file: string, gene: string, text: string]> = [
  ['nul.json', '\\u0000', UNSTORABLE],
  ['half-pair.json', '\\ud800', UNSTORABLE]
]
/** Too long for an index entry, which holds a prefix of it. */
const LONG_GENE = randomBytes(6000).toString('base64')
/** Below the 1 MB that the VCF parser takes for INFO, above what a tsvector holds. */
const MANY_WORDS = Array.from({ length: 90_000 }, (_, i) => `WORD${i}`).join('&')
const REPEAT_VCF =
  VCF.split('\n').slice(0, 2).join('\n') +
  `\nchr1\t9000\t.\tN\t<STR40>\t50\tPASS\tSVTYPE=STR;END=9100;REF=10;RU=CAG;VARID=HTT;REPID=HTT;Disease=${MANY_WORDS}\tGT\t0/1\n`
const withGene = (gene: string): string =>
  `{"variants":[{"chr":"chr1","pos":1,"ref":"A","alt":"G","gene_symbol":"${gene}"}]}`

describe.each(APP_BACKENDS)('a bad file says what is wrong with it: %s', (name, start) => {
  const isWeb = name.startsWith('web')
  const names = Object.keys(BAD_FILES)
  let app: AppBackend
  let dir: string
  const write = (file: string, content: string | Buffer): string => {
    const path = join(dir, file)
    writeFileSync(path, content)
    return path
  }
  const importError = (path: string, caseName: string): Promise<unknown> =>
    app.importFile(path, caseName).then(
      () => 'imported',
      (error: unknown) => error
    )

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'varlens-bad-files-'))
    app = await start()
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('imported on its own', async () => {
    const told: Record<string, unknown> = {}
    for (const file of names) {
      const error = await importError(write(file, BAD_FILES[file][0]), file)
      const { code, userMessage } = error as { code?: string; userMessage?: string }
      told[file] = [code, userMessage]
    }
    expect(told).toEqual(
      Object.fromEntries(
        names.map((file) => {
          const [, text, raw] = BAD_FILES[file]
          return [file, [raw === undefined ? 'VALIDATION' : 'PARSE_ERROR', text]]
        })
      )
    )
  }, 120_000)

  it('imported in a batch', async () => {
    const paths = names.map((file) => write(file, BAD_FILES[file][0]))
    const { details, failed } = await app.batchImport(paths, 'skip')
    expect(failed).toBe(names.length)
    expect(Object.fromEntries(details.map(({ error }, i) => [names[i], error]))).toEqual(
      Object.fromEntries(
        names.map((file) => {
          const [, text, raw] = BAD_FILES[file]
          return [file, isWeb ? text : (raw ?? text)]
        })
      )
    )
  }, 120_000)

  it.each([true, { a: 1 }, [[{ b: 2 }]]])('stores a cell that holds %j as text', async (cell) => {
    const columns = ['Chr', 'Pos', 'Ref', 'Alt', 'Gene', 'cDNA', 'MoI', 'ClinVar']
    const header = columns.map((id) => ({ id, dataDictionary: {} }))
    const row = columns.map((_, i) => ['chr1', 1, 'A', 'G'][i] ?? cell)
    const path = write('cells.json', json({ c: { header, data: [row] } }))
    expect(await app.importFile(path, `cells ${json(cell)}`)).toMatchObject({ variantCount: 1 })
  })

  it('skips a list entry that is no variant, and reads a header without a name', async () => {
    const variant = { chr: 'chr1', pos: 1, ref: 'A', alt: 'G', moi: [null, 1] }
    const list = write('null-entry.json', json({ variants: [null, 1, 'x', variant] }))
    const ids = ['Chr', 'Pos', 'Ref', 'Alt'].map((id) => ({ id }))
    const columnar = write(
      'null-column.json',
      json({ c: { header: [...ids, null], data: [['chr1', 1, 'A', 'G', 'x']] } })
    )
    expect(await app.importFile(list, 'null-entry')).toMatchObject({ variantCount: 1, skipped: 3 })
    expect(await app.importFile(columnar, 'null-column')).toMatchObject({ variantCount: 1 })
  }, 60_000)

  it.each(UNSTORABLE_GENES)('%s', async (file, gene, text) => {
    const error = await importError(write(file, withGene(gene)), file)
    if (isWeb) expect(error).toMatchObject({ code: 'INVALID_PARAMETERS', userMessage: text })
    else expect(error).toBe('imported')
  })

  it('a repeat with more words than a full-text entry holds', async () => {
    const error = await importError(write('many-words.vcf', REPEAT_VCF), 'many-words')
    if (isWeb) expect(error).toMatchObject({ code: 'INVALID_PARAMETERS', userMessage: TOO_LONG })
    else expect(error).toBe('imported')
  }, 60_000)

  it('imports a gene symbol longer than an index entry', async () => {
    const file = write('long-gene.json', withGene(LONG_GENE))
    expect(await app.importFile(file, 'long-gene')).toMatchObject({ variantCount: 1 })
  })
})
