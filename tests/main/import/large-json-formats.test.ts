// @vitest-environment node
/**
 * Format detection reads the head of a file only. A large but valid export must
 * be recognised from that head, and imported, while a file that shows no format
 * within the budget is still refused.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { detectFormat, FormatDetectionLimitError } from '../../../src/main/import/format-detection'
import { createMapperPipeline } from '../../../src/main/workers/import-pipeline'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'varlens-large-json-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const write = (name: string, content: unknown): string => {
  const path = join(dir, name)
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return path
}

/** Import what `detectFormat` says and return the mapped rows. */
async function importRows(path: string): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  for await (const row of await createMapperPipeline(path, await detectFormat(path))) rows.push(row)
  return rows
}

const GENES = 60_000
/** One gene dictionary entry per gene: more tokens than detection may read. */
const HEADER = [
  { id: 'Chr' },
  { id: 'Pos' },
  { id: 'Ref' },
  { id: 'Alt' },
  {
    id: 'Gene',
    type: 'dictionary',
    dataDictionary: Object.fromEntries(
      Array.from({ length: GENES }, (_, i) => [String(i), `GENE${i}`])
    )
  }
]
const ROW = ['1', 100, 'A', 'T', String(GENES - 1)]

describe('formats of large JSON files', () => {
  it('recognises and imports a wrapped columnar file with a huge gene dictionary', async () => {
    const path = write('dictionary.json', { CASE: { header: HEADER, data: [ROW] } })
    expect(await detectFormat(path)).toEqual({ format: 'columnar', caseKey: 'CASE' })
    const rows = await importRows(path)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ pos: 100, gene_symbol: `GENE${GENES - 1}` })
  })

  it('recognises a wrapped columnar file whose rows come before the header', async () => {
    const data = Array.from({ length: 40_000 }, (_, i) => ['1', i + 1, 'A', 'T', '1'])
    const path = write('rows-first.json', { CASE: { data, header: HEADER.slice(0, 4) } })
    expect(await detectFormat(path)).toEqual({ format: 'columnar', caseKey: 'CASE' })
  })

  it('recognises an object export whose samples come before its metadata', async () => {
    const variants = Array.from({ length: 20_000 }, (_, i) => ({
      chr: '1',
      pos: i + 1,
      ref: 'A',
      alt: 'T'
    }))
    const path = write('samples-first.json', { samples: { S1: { variants } }, metadata: {} })
    expect(await detectFormat(path)).toEqual({ format: 'object', caseKey: 'S1' })
    expect(await importRows(path)).toHaveLength(20_000)
  })

  it('finds the case of a columnar file behind another top-level key', async () => {
    const path = write('second-key.json', {
      version: '1',
      CASE: { header: HEADER.slice(0, 4), data: [ROW.slice(0, 4)] }
    })
    expect(await detectFormat(path)).toEqual({ format: 'columnar', caseKey: 'CASE' })
    expect(await importRows(path)).toHaveLength(1)
  })

  it('does not take an unrelated data array for the variants', async () => {
    const path = write('info.json', { info: { data: [1] }, variants: [] })
    expect(await detectFormat(path)).toEqual({ format: 'simple', caseKey: 'variants' })
  })

  it('still refuses a file that shows no format within the budget', async () => {
    const path = write('noise.json', { noise: new Array(300_000).fill(0) })
    await expect(detectFormat(path)).rejects.toThrow(FormatDetectionLimitError)
  })

  it('stops a string that never ends before it fills the memory', async () => {
    const path = join(dir, 'endless.json')
    writeFileSync(path, `{"variants":[{"chr":"${'x'.repeat(40 * 1024 * 1024)}`)
    await expect(importRows(path)).rejects.toThrow(/packed value exceeds/)
  }, 30_000)
})
