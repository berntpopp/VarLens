// @vitest-environment node
/** The default export file name contains the case name: no path may reach the log. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { lines } = vi.hoisted(() => ({ lines: [] as string[] }))
vi.mock('../../../src/main/services/MainLogger', () => {
  const log = (message: string): number => lines.push(message)
  return { mainLogger: { debug: log, info: log, warn: log, error: log } }
})

import { wrapHandler } from '../../../src/main/ipc/errorHandler'
import { exportPostgresVariants } from '../../../src/main/ipc/handlers/export-logic'

async function* oneRow(): AsyncGenerator<Record<string, unknown>> {
  yield { chr: '1', pos: 100, ref: 'A', alt: 'G' }
}

describe('export logging', () => {
  let dir: string
  beforeEach(() => {
    lines.length = 0
    dir = mkdtempSync(join(tmpdir(), 'varlens-export-log-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('logs the row count and format of a finished export, not its path', async () => {
    const result = await exportPostgresVariants(oneRow(), join(dir, 'Mustermann_Max.csv'), {})
    expect(result).toMatchObject({ success: true, rowCount: 1 })
    expect(lines.join('\n')).toContain('complete: 1 rows (csv)')
    expect(lines.join('\n')).not.toContain('Mustermann')
  })

  it('tells the user which path failed but keeps it out of the log', async () => {
    const target = join(dir, "O'Mustermann_Max", 'variants.csv')
    const error = await wrapHandler(() => exportPostgresVariants(oneRow(), target, {}))
    expect(error).toMatchObject({ userMessage: expect.stringContaining('Mustermann') })
    expect(lines.join('\n')).toContain('ENOENT')
    expect(lines.join('\n')).not.toContain('Mustermann')
    expect(lines.join('\n')).not.toContain(dir)
  })
})
