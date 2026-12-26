// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createMapperPipeline } from '../../../src/main/workers/import-mapper-pipeline'

let dir: string
let uncaught: unknown[]
const onUncaught = (error: unknown): void => void uncaught.push(error)
let previous: NodeJS.UncaughtExceptionListener[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'varlens-json-cancel-'))
  uncaught = []
  previous = process.listeners('uncaughtException')
  process.removeAllListeners('uncaughtException').on('uncaughtException', onUncaught)
})
afterEach(() => {
  process.removeAllListeners('uncaughtException')
  for (const listener of previous) process.on('uncaughtException', listener)
  rmSync(dir, { recursive: true, force: true })
})

it('an import that stops after the file was read to its end does not crash the worker', async () => {
  const filePath = join(dir, 'small.json')
  const variants = Array.from({ length: 50 }, (_, i) => ({
    chr: '1',
    pos: i + 1,
    ref: 'A',
    alt: 'C'
  }))
  writeFileSync(filePath, JSON.stringify({ variants }))
  const stream = await createMapperPipeline(filePath, { format: 'simple', caseKey: 'variants' })
  const rows: unknown[] = []
  for await (const row of stream) {
    if (rows.push(row) < 20) continue
    await pause(100) // a batch is written: the rest of the file is read meanwhile
    stream.destroy()
    break
  }
  await pause(100)
  expect(uncaught).toEqual([])
})
