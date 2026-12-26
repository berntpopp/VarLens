import { execFileSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'

import {
  cancelActiveExport,
  exportPostgresCohort,
  exportPostgresVariants
} from '../../../src/main/ipc/handlers/export-logic'
import { isAnyThreadStuck } from '../../../src/main/services/drive/stuck-threads'

const moving = vi.hoisted(() => ({ rename: null as (() => Promise<void>) | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const rename: typeof actual.rename = (from, to) => moving.rename?.() ?? actual.rename(from, to)
  return { ...actual, rename, default: { ...actual, rename } }
})

describe('postgres export logic', () => {
  it('returns an export error when the CSV stream cannot be opened', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-pg-export-'))
    await rm(tempDir, { recursive: true, force: true })

    await expect(
      Promise.race([
        exportPostgresVariants(
          (async function* () {
            yield { id: 1, chr: '1' }
          })(),
          join(tempDir, 'missing', 'variants.csv'),
          {}
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('export did not settle')), 1000)
        )
      ])
    ).rejects.toMatchObject({
      message: expect.stringMatching(/ENOENT/),
      userMessage: expect.stringMatching(/ENOENT/)
    })
  })

  it('streams postgres cohort rows to CSV with cohort export columns', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-pg-cohort-export-'))
    const outputFilePath = join(tempDir, 'cohort.csv')

    try {
      const result = await exportPostgresCohort(
        (async function* () {
          yield {
            chr: '1',
            pos: 101,
            ref: 'A',
            alt: 'G',
            gene_symbol: 'BRCA1',
            carrier_count: 2,
            total_cases: 4,
            cohort_frequency: 0.5
          }
        })(),
        outputFilePath,
        {}
      )

      expect(result).toEqual({ success: true, filePath: outputFilePath, rowCount: 1 })

      const { readFile } = await import('node:fs/promises')
      const csv = await readFile(outputFilePath, 'utf8')

      expect(csv).toContain('Chromosome,Position,Reference,Alternate,Gene')
      expect(csv).toContain('1,101,A,G,BRCA1')
      expect(csv).toContain('2,4,50.0%')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'can be cancelled while its file does not answer',
    async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'varlens-pg-cancel-export-'))
      // Nobody reads from it, so that opening it hangs.
      const outputFilePath = join(tempDir, 'fifo')
      execFileSync('mkfifo', [outputFilePath])
      try {
        const rows = (async function* () {
          yield { id: 1, chr: '1' }
        })()
        const outcome = exportPostgresVariants(rows, outputFilePath, {})
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(await cancelActiveExport()).toBe(true)
        expect(await outcome).toMatchObject({ success: false, cancelled: true })
        expect(isAnyThreadStuck()).toBe(true)
      } finally {
        closeSync(openSync(outputFilePath, 'r+'))
        await vi.waitFor(() => expect(isAnyThreadStuck()).toBe(false))
        await rm(tempDir, { recursive: true, force: true })
      }
    }
  )

  it('says after a cancel that the file may still be written when it is just moved into place', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'varlens-pg-late-export-'))
    let endRename!: () => void
    const isMoving = new Promise<void>((resolve) => {
      moving.rename = () => {
        resolve()
        return new Promise((done) => (endRename = done))
      }
    })
    try {
      const rows = (async function* () {
        yield { id: 1, chr: '1' }
      })()
      const outcome = exportPostgresVariants(rows, join(tempDir, 'out.csv'), {})
      const isRefused = expect(outcome).rejects.toMatchObject({
        userMessage: expect.stringContaining('may still be finished')
      })
      await isMoving
      await cancelActiveExport()
      await isRefused
    } finally {
      moving.rename = null
      endRename()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
