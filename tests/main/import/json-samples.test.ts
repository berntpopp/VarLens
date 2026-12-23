// @vitest-environment node
/** Which samples a JSON export holds, read from the whole file without keeping it. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { expandSampleChoices, inspectBatchFile } from '../../../src/main/import/batch-utils'
import { detectFormat } from '../../../src/main/import/format-detection'
import { listJsonSamples } from '../../../src/main/import/json-samples'
import { createMapperPipeline } from '../../../src/main/workers/import-mapper-pipeline'
import { JSON_SAMPLE_LIMITS } from '../../../src/shared/config/import.config'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'varlens-json-samples-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const write = (content: unknown, name = 'file.json'): string => {
  const path = join(dir, name)
  const isRaw = typeof content === 'string' || Buffer.isBuffer(content)
  writeFileSync(path, isRaw ? content : JSON.stringify(content))
  return path
}
const list = async (path: string): Promise<string[]> =>
  await listJsonSamples(path, await detectFormat(path))

const VARIANT = { chr: '1', pos: 100, ref: 'A', alt: 'T' }
const CASE = { header: [{ id: 'Chr' }, { id: 'Pos' }, { id: 'Ref' }, { id: 'Alt' }], data: [] }

describe('listJsonSamples', () => {
  it('lists the samples of an object export and nothing that only looks like one', async () => {
    const path = write({
      metadata: { samples: { NOT_A_SAMPLE: { variants: [] } }, note: '"samples": {"X": {' },
      samples: {
        'S "1"': { variants: [{ ...VARIANT, samples: { NESTED: 1 }, text: 'a\\"b{[' }] },
        Zoë: { variants: [] },
        S3: { phenotype: 'no variants' }
      }
    })
    expect(await list(path)).toEqual(['S "1"', 'Zoë', 'S3'])
  })

  it('lists the cases of a columnar export: the objects with a data array', async () => {
    const path = write({ A: CASE, metadata: { data: [] }, info: { data: 'x' }, B: CASE })
    expect(await list(path)).toEqual(['A', 'B'])
  })

  it('reads names that lie across the chunks of a large compressed file', async () => {
    const filler = { ...VARIANT, note: 'é"\\'.repeat(200) }
    const names = Array.from({ length: 700 }, (_, i) => `sample é "${i}" ${'n'.repeat(i % 97)}`)
    const samples = Object.fromEntries(names.map((n) => [n, { variants: [filler, filler] }]))
    const path = write(gzipSync(JSON.stringify({ metadata: {}, samples })), 'large.json.gz')
    expect(await list(path)).toEqual(names)
  })

  it('does not scan formats that hold one sample', async () => {
    expect(await list(write({ variants: [VARIANT] }))).toEqual([])
    expect(await list(write(CASE))).toEqual([])
  })

  it('refuses more names than the wizard can list', async () => {
    const samples = Object.fromEntries(
      Array.from({ length: JSON_SAMPLE_LIMITS.count + 1 }, (_, i) => [`S${i}`, {}])
    )
    await expect(list(write({ metadata: {}, samples }))).rejects.toThrow(/more than 5,000 samples/)
  })
})

describe('inspectBatchFile', () => {
  const NONE = { suggested: null, confidence: 'none' }

  it('reports several samples, and a name that stands for two of them', async () => {
    const path = write(
      '{"metadata":{},"samples":{"A":{"variants":[]},"B":{"variants":[]},"A":{"variants":[]},"":{}}}'
    )
    expect(await inspectBatchFile(path)).toEqual({
      build: NONE,
      samples: [{ name: 'A', repeated: true }, { name: 'B' }, { name: '' }]
    })
  })

  it('reports no samples for a file with one', async () => {
    const path = write({ metadata: {}, samples: { A: { variants: [VARIANT] } } })
    expect(await inspectBatchFile(path)).toEqual({ build: NONE })
  })
})

describe('the import of one sample', () => {
  const positions = async (path: string, sample?: string): Promise<unknown[]> => {
    const rows: unknown[] = []
    const stream = await createMapperPipeline(path, await detectFormat(path, sample))
    for await (const row of stream) rows.push((row as { pos: number }).pos)
    return rows
  }

  it('refuses a sample that the file does not hold', async () => {
    const path = write({ metadata: {}, samples: { A: { variants: [VARIANT] } } })
    await expect(positions(path, 'B')).rejects.toThrow('The file holds no sample "B".')
    expect(await positions(path, 'A')).toEqual([100])
    await expect(positions(write({ A: CASE }), 'B')).rejects.toThrow('holds no sample "B"')
  })

  it('never merges two samples of one name, chosen or not', async () => {
    const list = JSON.stringify([VARIANT])
    const object = `{"metadata":{},"samples":{"A":{"variants":${list}},"B":{"variants":${list}},"A":{"variants":${list}}}}`
    const one = `{"header":${JSON.stringify(CASE.header)},"data":[["1",100,"A","T"]]}`
    for (const content of [object, `{"A":${one},"B":${one},"A":${one}}`]) {
      const path = write(content)
      await expect(positions(path)).rejects.toThrow('names sample "A" more than once')
      await expect(positions(path, 'A')).rejects.toThrow('names sample "A" more than once')
      expect(await positions(path, 'B')).toEqual([100])
    }
  })
})

describe('expandSampleChoices', () => {
  const file = { inputPath: '/a.json', fileName: 'a.json' }

  it('makes one entry per chosen sample and keeps other files whole', () => {
    const other = { inputPath: '/b.json', fileName: 'b.json' }
    const choices = [
      { filePath: '/a.json', sample: 'S1', caseName: ' Case 1 ' },
      { filePath: '/a.json', sample: '', caseName: 'Case 2' }
    ]
    expect(expandSampleChoices([file, other], choices)).toEqual([
      { ...file, fileName: 'a.json (S1)', sample: 'S1', caseName: 'Case 1' },
      { ...file, fileName: 'a.json (unnamed sample)', sample: '', caseName: 'Case 2' },
      other
    ])
  })

  it('refuses samples of a file that is not in the batch', () => {
    const choices = [{ filePath: '/x.json', sample: 'S1', caseName: 'C' }]
    expect(() => expandSampleChoices([file], choices)).toThrow(/not in the batch/)
  })
})
