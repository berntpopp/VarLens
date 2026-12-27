import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

// Phase 16+: VCF imports write via runBulkCopy (pg-copy-streams). The mock
// here drains the rows iterator so the worker's per-batch contract still
// runs, but doesn't go through a real pg connection. Repository contract
// (id reservation + extension-row variant_id resolution) is exercised in
// tests/main/storage/postgres-vcf-import-repository.test.ts.
vi.mock('../../../src/main/storage/postgres/postgres-bulk-write', () => ({
  runBulkCopy: vi.fn(
    async (params: {
      rows: AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>
    }) => {
      for await (const row of params.rows as AsyncIterable<Record<string, unknown>>) {
        void row
      }
    }
  )
}))

// C3: spy on the cohort summary repo so the import-wiring tests can assert the
// post-loop SAVEPOINT block calls incrementalAdd /
// refreshColumnMetas without standing up a real Postgres. Each test overrides
// the mock implementations via the exported spies below.
type SummaryScopeArg = { client: { query: (sql: string) => unknown } }
const prepareAddSpy = vi.fn<(scope: SummaryScopeArg) => Promise<void>>(async () => undefined)
const incrementalAddSpy = vi.fn<(scope: SummaryScopeArg) => Promise<void>>(async () => undefined)
const refreshColumnMetasSpy = vi.fn<(scope: SummaryScopeArg) => Promise<void>>(
  async () => undefined
)
const markStaleSpy = vi.fn(async () => undefined)
vi.mock('../../../src/main/storage/postgres/PostgresCohortSummaryRepository', () => ({
  PostgresCohortSummaryRepository: class {
    prepareAdd = prepareAddSpy
    incrementalAdd = incrementalAddSpy
    refreshColumnMetas = refreshColumnMetasSpy
    markStale = markStaleSpy
  }
}))

import { runImportBehindHealthyFence as runImport } from './support/healthy-import-fence'
import {
  POSTGRES_IMPORT_CANCELLATION_MESSAGE,
  type PostgresImportWorkerStartMessage
} from '../../../src/shared/types/postgres-import-worker'

const acquiredImportLock = { rows: [{ locked: true }] }

describe('postgres-import-worker runImport', () => {
  it('refuses a second workspace import while another session owns the advisory lock', async () => {
    const messages: unknown[] = []
    const detectFormat = vi.fn()
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }) => {
        const text = typeof sql === 'string' ? sql : sql.text
        if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }] }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }

    await runImport(
      {
        createClient: () => client as never,
        detectFormat,
        createVcfMappedStream: async () => Readable.from([]) as never,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'single-file',
        caseName: 'locked',
        filePath: '/tmp/a.vcf'
      },
      (message) => messages.push(message)
    )

    expect(detectFormat).not.toHaveBeenCalled()
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'error',
        message: expect.stringMatching(/already in progress/)
      })
    )
  })

  describe('batch lease', () => {
    // In a batch, the coordinator's control connection owns the workspace
    // import lock and runs interrupted-import recovery once. A worker that
    // took the lock or ran recovery itself would block or wipe its siblings.
    function leaseClient(holderHasLock: boolean) {
      const texts: string[] = []
      const client = {
        connect: vi.fn(async () => undefined),
        query: vi.fn(async (sql: string | { text: string }, values?: unknown[]) => {
          const text = typeof sql === 'string' ? sql : sql.text
          texts.push(text)
          if (text.includes('pg_locks')) {
            expect(values).toEqual([4242, 'public'])
            return { rows: holderHasLock ? [{ held: true }] : [] }
          }
          return { rows: [] }
        }),
        end: vi.fn(async () => undefined)
      }
      return { client, texts }
    }

    async function runLeased(holderHasLock: boolean) {
      const { client, texts } = leaseClient(holderHasLock)
      const messages: unknown[] = []
      const detectFormat = vi.fn(async () => {
        throw new Error('stop after the lease check')
      })
      await runImport(
        {
          createClient: () => client as never,
          detectFormat: detectFormat as never,
          createVcfMappedStream: async () => Readable.from([]) as never,
          createMapperPipeline: async () => Readable.from([]),
          statFile: () => ({ size: 0 })
        },
        {
          type: 'start',
          client: { connectionString: 'postgres://x' },
          schema: 'public',
          mode: 'single-file',
          caseName: 'leased',
          filePath: '/tmp/a.vcf',
          lease: { holderPid: 4242, generation: 1 }
        },
        (message) => messages.push(message)
      )
      return { texts, messages, detectFormat }
    }

    it('neither takes the workspace lock nor runs recovery when the coordinator holds the lease', async () => {
      const { texts, detectFormat } = await runLeased(true)

      expect(detectFormat).toHaveBeenCalled()
      expect(texts.some((text) => text.includes('pg_try_advisory_lock'))).toBe(false)
      expect(texts.some((text) => text.includes("import_status = 'importing'"))).toBe(false)
    })

    it('refuses to import when the named coordinator does not hold the workspace lock', async () => {
      const { messages, detectFormat } = await runLeased(false)

      expect(detectFormat).not.toHaveBeenCalled()
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: expect.stringMatching(/lease/i)
        })
      )
    })
  })

  it('fails closed when PostgreSQL does not confirm advisory-lock ownership', async () => {
    const messages: unknown[] = []
    const detectFormat = vi.fn()
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async () => ({ rows: [] })),
      end: vi.fn(async () => undefined)
    }

    await runImport(
      {
        createClient: () => client as never,
        detectFormat,
        createVcfMappedStream: async () => Readable.from([]) as never,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'single-file',
        caseName: 'unconfirmed-lock',
        filePath: '/tmp/a.vcf'
      },
      (message) => messages.push(message)
    )

    expect(detectFormat).not.toHaveBeenCalled()
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'error',
        message: expect.stringMatching(/already in progress/)
      })
    )
  })

  it('drives VCF parsing and writes through PostgresVcfImportRepository', async () => {
    const queries: string[] = []
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
        const text = typeof sql === 'string' ? sql : sql.text
        queries.push(text)
        if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
        if (text.startsWith('SELECT id FROM') && text.includes('"cases')) return { rows: [] }
        if (text.startsWith('INSERT INTO') && text.includes('"cases')) return { rows: [{ id: 13 }] }
        // Phase 16+: ID reservation via pg_get_serial_sequence + generate_series.
        if (text.includes('pg_get_serial_sequence') && text.includes('generate_series')) {
          const n = (params?.[1] as number) ?? 0
          return {
            rows: Array.from({ length: n }, (_, i) => ({
              ordinal: String(i),
              id: String(5000 + i)
            }))
          }
        }
        if (text.includes('pg_get_serial_sequence')) return { rows: [{ id: 13 }] }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const messages: unknown[] = []

    // Build a minimal mapped row matching the VcfMappedVariant shape.
    const fakeVariant = {
      chr: '1',
      pos: 100,
      ref: 'A',
      alt: 'T',
      gene_symbol: 'BRCA1',
      omim_mim_number: null,
      consequence: 'HIGH',
      gnomad_af: null,
      cadd: null,
      clinvar: null,
      gt_num: '0/1',
      func: 'missense_variant',
      qual: 50,
      hpo_sim_score: null,
      transcript: 'ENST1',
      cdna: 'c.1A>T',
      aa_change: 'p.M1I',
      hpo_match: null,
      moi: null,
      gq: 99,
      dp: 30,
      ad_ref: 15,
      ad_alt: 15,
      ab: 0.5,
      filter: 'PASS',
      info_json: null,
      source_format: 'vcf',
      variant_type: 'snv',
      end_pos: null,
      sv_type: null,
      sv_length: null,
      caller: null
    }

    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async () => Readable.from([fakeVariant, fakeVariant]) as never,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'single-file',
        caseName: 'VCF case',
        filePath: '/tmp/a.vcf.gz',
        format: 'vcf',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' },
        batchSize: 1
      },
      (m) => messages.push(m)
    )

    // Phase 16.1: relaxImportSessionLimits issues SET statement_timeout = 0
    // (and friends) before any BEGIN. The transaction lifecycle is still
    // present, just no longer the very first query.
    expect(queries).toContain('BEGIN')
    expect(queries).toContain('COMMIT')
    // VCF imports now write via COPY FROM STDIN (mocked at the runBulkCopy
    // boundary in this test's deps), but the post-loop variant_count update
    // is unchanged.
    expect(queries.find((q) => q.includes('"variant_frequency"'))).toBeUndefined()
    expect(queries.find((q) => q.startsWith('UPDATE') && q.includes('variant_count'))).toBeDefined()
    const reserveIndexes = queries.flatMap((query, index) =>
      query.includes('generate_series') ? [index] : []
    )
    const caseInsertIndex = queries.findIndex(
      (query) => query.startsWith('INSERT INTO') && query.includes('"cases')
    )
    expect(reserveIndexes).toHaveLength(2)
    expect(queries.slice(reserveIndexes[0], reserveIndexes[1])).toContain('COMMIT')
    expect(caseInsertIndex).toBeLessThan(reserveIndexes[0])

    const complete = messages.find(
      (m): m is { type: 'complete'; result: { variantCount: number } } =>
        (m as { type: string }).type === 'complete'
    )
    expect(complete).toBeDefined()
    expect(complete?.result.variantCount).toBe(2)
  })

  it('rolls back a single-file VCF when the stream fails after a flushed batch', async () => {
    const queries: string[] = []
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
        const text = typeof sql === 'string' ? sql : sql.text
        queries.push(text)
        if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
        if (text.startsWith('SELECT id FROM') && text.includes('"cases')) return { rows: [] }
        if (text.startsWith('INSERT INTO') && text.includes('"cases')) return { rows: [{ id: 13 }] }
        if (text.includes('pg_get_serial_sequence') && text.includes('generate_series')) {
          const n = (params?.[1] as number) ?? 0
          return {
            rows: Array.from({ length: n }, (_, i) => ({
              ordinal: String(i),
              id: String(5000 + i)
            }))
          }
        }
        if (text.includes('pg_get_serial_sequence')) return { rows: [{ id: 13 }] }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const messages: unknown[] = []
    const fakeVariant = {
      chr: '1',
      pos: 100,
      ref: 'A',
      alt: 'T',
      gene_symbol: null,
      omim_mim_number: null,
      consequence: null,
      gnomad_af: null,
      cadd: null,
      clinvar: null,
      gt_num: null,
      func: null,
      qual: null,
      hpo_sim_score: null,
      transcript: null,
      cdna: null,
      aa_change: null,
      hpo_match: null,
      moi: null,
      gq: null,
      dp: null,
      ad_ref: null,
      ad_alt: null,
      ab: null,
      filter: null,
      info_json: null,
      source_format: 'vcf',
      variant_type: 'snv',
      end_pos: null,
      sv_type: null,
      sv_length: null,
      caller: null
    }

    async function* rows(): AsyncGenerator<typeof fakeVariant, void, void> {
      yield fakeVariant
      throw new Error('stream failed after flushed batch')
    }

    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async () => rows() as never,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'single-file',
        caseName: 'VCF case',
        filePath: '/tmp/a.vcf.gz',
        format: 'vcf',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' },
        batchSize: 1
      },
      (m) => messages.push(m)
    )

    expect(queries).toContain('COMMIT')
    expect(queries.some((query) => query.includes('DELETE FROM "public"."variants_all"'))).toBe(
      true
    )
    expect(queries.some((query) => query.includes('DELETE FROM "public"."cases_all"'))).toBe(true)
    const error = messages.find((m): m is { type: 'error'; message: string } => {
      return (m as { type: string }).type === 'error'
    })
    expect(error?.message).toMatch(/stream failed after flushed batch/)
  })

  it('runs one transaction per file in multi-file mode and surfaces per-file errors', async () => {
    const queries: string[] = []
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
        const text = typeof sql === 'string' ? sql : sql.text
        queries.push(text)
        if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
        // For the duplicate check (fileIndex 0) return empty; for the case-lookup
        // (fileIndex >= 1) return the case that file 1 created.
        if (text.startsWith('SELECT id FROM') && text.includes('"cases')) {
          // File 1 duplicate check fires before INSERT — return empty.
          // File 2 case lookup fires after file 1 committed — return the case.
          const alreadyInserted = queries.filter(
            (q) => q.startsWith('INSERT INTO') && q.includes('"cases')
          ).length
          return alreadyInserted > 0 ? { rows: [{ id: 21 }] } : { rows: [] }
        }
        if (text.startsWith('INSERT INTO') && text.includes('"cases')) {
          return { rows: [{ id: 21 }] }
        }
        if (text.includes('pg_get_serial_sequence') && text.includes('generate_series')) {
          const n = (params?.[1] as number) ?? 0
          return {
            rows: Array.from({ length: n }, (_, i) => ({
              ordinal: String(i),
              id: String(5000 + i)
            }))
          }
        }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const { Readable } = await import('node:stream')
    const fakeRow = {
      chr: '1',
      pos: 100,
      ref: 'A',
      alt: 'T',
      gene_symbol: null,
      omim_mim_number: null,
      consequence: null,
      gnomad_af: null,
      cadd: null,
      clinvar: null,
      gt_num: null,
      func: null,
      qual: null,
      hpo_sim_score: null,
      transcript: null,
      cdna: null,
      aa_change: null,
      hpo_match: null,
      moi: null,
      gq: null,
      dp: null,
      ad_ref: null,
      ad_alt: null,
      ab: null,
      filter: null,
      info_json: null,
      source_format: 'vcf',
      variant_type: 'snv',
      end_pos: null,
      sv_type: null,
      sv_length: null,
      caller: null
    }
    const messages: unknown[] = []
    async function* failingSecondFile(): AsyncGenerator<typeof fakeRow, void, void> {
      yield fakeRow
      throw new Error('late failure in file 2')
    }
    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async (filePath) =>
          filePath.endsWith('/b.vcf.gz')
            ? (failingSecondFile() as never)
            : (Readable.from([fakeRow]) as never),
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'multi-file',
        caseName: 'Multi',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' },
        files: [
          {
            filePath: '/tmp/a.vcf.gz',
            variantType: 'snv-indel',
            annotationFormat: null,
            caller: null
          },
          {
            filePath: '/tmp/b.vcf.gz',
            variantType: 'snv-indel',
            annotationFormat: null,
            caller: null
          }
        ],
        batchSize: 1
      },
      (m) => messages.push(m)
    )

    // Each production batch commits independently; failed current-file rows
    // are deleted in bounded cleanup transactions before bookkeeping.
    const beginCount = queries.filter((q) => q === 'BEGIN').length
    // The provisional case (its own fenced transaction), two production
    // batches, bounded failed-file cleanup, and one atomic
    // bookkeeping/publication transaction.
    expect(beginCount).toBe(6)
    expect(queries.some((query) => query.includes('DELETE FROM "public"."variants_all"'))).toBe(
      true
    )
    expect(queries.includes('COMMIT')).toBe(true)

    const complete = messages.find(
      (m): m is { type: 'complete'; result: { files: Array<{ error?: string }> } } =>
        (m as { type: string }).type === 'complete'
    )
    expect(complete).toBeDefined()
    const result = complete!.result
    expect(result.files[0].error).toBeUndefined()
    expect(result.files[1].error).toMatch(/late failure in file 2/)

    const provenanceCall = client.query.mock.calls.find(([sql]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      return text.includes('INSERT INTO') && text.includes('"case_data_info"')
    })
    expect(provenanceCall?.[1]?.[1]).toBe('a.vcf.gz')
  })

  it('opens client, runs BEGIN/COMMIT for single-file JSON, posts complete', async () => {
    const queries: string[] = []
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }) => {
        const text = typeof sql === 'string' ? sql : sql.text
        queries.push(text)
        if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] }
        if (typeof sql === 'string' && sql.startsWith('SELECT id FROM')) return { rows: [] }
        if (typeof sql === 'string' && sql.includes('"cases"') && sql.startsWith('INSERT')) {
          return { rows: [{ id: 11 }] }
        }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const messages: unknown[] = []
    const post = (m: unknown) => messages.push(m)

    const start: PostgresImportWorkerStartMessage = {
      type: 'start',
      client: { connectionString: 'postgres://x' },
      schema: 'public',
      mode: 'single-file',
      caseName: 'JSON case',
      filePath: '/tmp/a.json',
      format: 'json',
      vcfOptions: { fallbackGenomeBuild: 'GRCh38' }
    }

    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'simple', caseKey: '' }) as never,
        createMapperPipeline: async () => {
          const { Readable } = await import('node:stream')
          return Readable.from([{ chr: '1', pos: 1, ref: 'A', alt: 'T' }])
        },
        createVcfMappedStream: () => Promise.reject(new Error('not a VCF import')),
        statFile: () => ({ size: 100 })
      },
      start,
      post
    )

    // Phase 16.1: relaxImportSessionLimits issues SET statement_timeout = 0
    // before any BEGIN.
    expect(queries).toContain('BEGIN')
    expect(queries.some((q) => q.startsWith('SELECT id FROM'))).toBe(true)
    expect(queries.some((q) => q.includes('"cases"') && q.startsWith('INSERT'))).toBe(true)
    expect(queries).toContain('COMMIT')
    expect(queries.at(-1)).toContain('pg_advisory_unlock')

    const complete = messages.find(
      (m): m is { type: 'complete' } => (m as { type: string }).type === 'complete'
    )
    expect(complete).toBeDefined()
  })

  it('rolls back a single-file JSON import when the stream fails after a flushed batch', async () => {
    const queries: string[] = []
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }) => {
        const text = typeof sql === 'string' ? sql : sql.text
        queries.push(text)
        if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
        if (text.startsWith('SELECT id FROM')) return { rows: [] }
        if (text.startsWith('INSERT INTO') && text.includes('"cases"')) {
          return { rows: [{ id: 11 }] }
        }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const messages: unknown[] = []
    async function* rows(): AsyncGenerator<Record<string, unknown>, void, void> {
      yield { chr: '1', pos: 1, ref: 'A', alt: 'T' }
      throw new Error('late JSON stream failure')
    }

    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'simple', caseKey: '' }) as never,
        createMapperPipeline: async () => Readable.from(rows()),
        createVcfMappedStream: async () => Readable.from([]) as never,
        statFile: () => ({ size: 100 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'single-file',
        caseName: 'JSON case',
        filePath: '/tmp/a.json',
        format: 'json',
        vcfOptions: { fallbackGenomeBuild: 'GRCh38' },
        batchSize: 1
      },
      (message) => messages.push(message)
    )

    expect(queries).toContain('ROLLBACK')
    expect(queries).not.toContain('COMMIT')
    expect(messages).toContainEqual({ type: 'error', message: 'late JSON stream failure' })
  })

  it('loads BedFilter and applies pre/post-mapping filters in multi-file mode', async () => {
    const queries: string[] = []
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
        const text = typeof sql === 'string' ? sql : sql.text
        queries.push(text)
        if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
        if (text.startsWith('SELECT id FROM') && text.includes('"cases')) return { rows: [] }
        if (text.startsWith('INSERT INTO') && text.includes('"cases')) return { rows: [{ id: 11 }] }
        if (text.includes('"variants"') && text.includes('jsonb_to_recordset')) {
          const payload = JSON.parse(String((params as unknown[])[0])) as unknown[]
          return { rows: payload.map((_, i) => ({ id: 6000 + i })) }
        }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const { Readable } = await import('node:stream')

    let createVcfMappedStreamCalledWithFilters: unknown = undefined
    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async (_filePath, options) => {
          createVcfMappedStreamCalledWithFilters = options.filters
          return Readable.from([]) as never
        },
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'multi-file',
        caseName: 'F',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' },
        files: [
          {
            filePath: '/tmp/a.vcf.gz',
            variantType: 'snv-indel',
            annotationFormat: null,
            caller: null
          }
        ],
        filters: {
          passOnly: true,
          minQual: 30,
          minGq: 20,
          minDp: 10
          // Omit bedFilePath — we don't want to read a real BED file in the test.
        }
      },
      () => {}
    )

    // Verify the worker constructed an ImportFilters and passed it to the stream factory.
    expect(createVcfMappedStreamCalledWithFilters).toBeDefined()
    const filters = createVcfMappedStreamCalledWithFilters as Record<string, unknown>
    expect(filters.passOnly).toBe(true)
    expect(filters.minQual).toBe(30)
    expect(filters.minGq).toBe(20)
    expect(filters.minDp).toBe(10)
    // bedFilter is undefined because we didn't supply a bedFilePath.
    expect(filters.bedFilter).toBeUndefined()
  })

  it('fails closed when an explicitly requested BED filter cannot be loaded', async () => {
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }) => {
        const text = typeof sql === 'string' ? sql : sql.text
        return text.includes('pg_try_advisory_lock') ? acquiredImportLock : { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const createVcfMappedStream = vi.fn(async () => Readable.from([]) as never)
    const messages: Array<{ type: string; message?: string }> = []

    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'multi-file',
        caseName: 'F',
        files: [
          {
            filePath: '/tmp/a.vcf.gz',
            variantType: 'snv-indel',
            annotationFormat: null,
            caller: null
          }
        ],
        filters: { bedFilePath: '/tmp/varlens-missing-pg-filter.bed' }
      },
      (message) => messages.push(message)
    )

    expect(createVcfMappedStream).not.toHaveBeenCalled()
    expect(messages).toContainEqual(
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/ENOENT/i) })
    )
  })

  // Was "only to append files": bug-parity with the SQLite first-file bug (#484).
  it('applies multi-file filters to every file, including the base file that creates the case', async () => {
    const client = {
      connect: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string | { text: string }) => {
        const text = typeof sql === 'string' ? sql : sql.text
        if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
        if (text.startsWith('INSERT INTO') && text.includes('"cases_all"')) {
          return { rows: [{ id: 11 }] }
        }
        return { rows: [] }
      }),
      end: vi.fn(async () => undefined)
    }
    const { Readable } = await import('node:stream')
    const filtersByFile = new Map<string, unknown>()

    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async (filePath, options) => {
          filtersByFile.set(filePath, options.filters)
          return Readable.from([]) as never
        },
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 })
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'multi-file',
        caseName: 'F',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' },
        files: [
          {
            filePath: '/tmp/base.vcf.gz',
            variantType: 'snv-indel',
            annotationFormat: null,
            caller: null
          },
          {
            filePath: '/tmp/append.vcf.gz',
            variantType: 'snv-indel',
            annotationFormat: null,
            caller: null
          }
        ],
        filters: {
          passOnly: true,
          minQual: 30
        }
      },
      () => {}
    )

    for (const file of ['/tmp/base.vcf.gz', '/tmp/append.vcf.gz']) {
      expect(filtersByFile.get(file)).toMatchObject({ passOnly: true, minQual: 30 })
    }
  })
})

describe('postgres-import-worker — C3 import wiring', () => {
  beforeEach(() => {
    prepareAddSpy.mockReset().mockResolvedValue(undefined)
    incrementalAddSpy.mockReset().mockResolvedValue(undefined)
    refreshColumnMetasSpy.mockReset().mockResolvedValue(undefined)
    markStaleSpy.mockReset().mockResolvedValue(undefined)
  })

  const fakeVariant = {
    chr: '1',
    pos: 100,
    ref: 'A',
    alt: 'T',
    gene_symbol: 'BRCA1',
    omim_mim_number: null,
    consequence: 'HIGH',
    gnomad_af: null,
    cadd: null,
    clinvar: null,
    gt_num: '0/1',
    func: 'missense_variant',
    qual: 50,
    hpo_sim_score: null,
    transcript: 'ENST1',
    cdna: 'c.1A>T',
    aa_change: 'p.M1I',
    hpo_match: null,
    moi: null,
    gq: 99,
    dp: 30,
    ad_ref: 15,
    ad_alt: 15,
    ab: 0.5,
    filter: 'PASS',
    info_json: null,
    source_format: 'vcf',
    variant_type: 'snv',
    end_pos: null,
    sv_type: null,
    sv_length: null,
    caller: null
  }

  type QueryFn = (
    sql: string | { text: string },
    params?: unknown[]
  ) => Promise<{ rows: unknown[] }>
  const makeClient = (
    queries: string[]
  ): {
    connect: Mock<() => Promise<void>>
    query: Mock<QueryFn>
    end: Mock<() => Promise<void>>
  } => ({
    connect: vi.fn(async () => undefined),
    query: vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      queries.push(text)
      if (text.includes('pg_try_advisory_lock')) return acquiredImportLock
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] }
      if (text.startsWith('SELECT id FROM') && text.includes('"cases')) return { rows: [] }
      if (text.startsWith('INSERT INTO') && text.includes('"cases')) return { rows: [{ id: 13 }] }
      if (text.includes('pg_get_serial_sequence') && text.includes('generate_series')) {
        const n = (params?.[1] as number) ?? 0
        return {
          rows: Array.from({ length: n }, (_, i) => ({ ordinal: String(i), id: String(5000 + i) }))
        }
      }
      return { rows: [] }
    }),
    end: vi.fn(async () => undefined)
  })

  const runVcfSingleFile = async (
    client: ReturnType<typeof makeClient>,
    messages: unknown[],
    overrides: { isCancellationRequested?: () => boolean } = {}
  ): Promise<void> => {
    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async () => Readable.from([fakeVariant]) as never,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 }),
        ...overrides
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'single-file',
        caseName: 'VCF case',
        filePath: '/tmp/a.vcf.gz',
        format: 'vcf',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' }
      },
      (m) => messages.push(m)
    )
  }

  it('updates cohort_variant_summary after a successful import', async () => {
    const queries: string[] = []
    const client = makeClient(queries)
    const messages: unknown[] = []
    await runVcfSingleFile(client, messages)

    // The summary update is wrapped in a SAVEPOINT inside the post-loop txn.
    expect(queries).toContain('SAVEPOINT cohort_summary')
    expect(queries).toContain('RELEASE SAVEPOINT cohort_summary')
    expect(queries).not.toContain('ROLLBACK TO SAVEPOINT cohort_summary')

    expect(incrementalAddSpy).toHaveBeenCalledTimes(1)
    expect(incrementalAddSpy).toHaveBeenCalledWith(
      expect.objectContaining({ schema: 'public', caseId: 13 })
    )
    // Publication touches only this case's rows: cohort frequency is derived
    // at read time, so no statement rewrites the rest of the summary.
    expect(queries.some((q) => q.includes('cohort_frequency ='))).toBe(false)
    expect(refreshColumnMetasSpy).toHaveBeenCalledWith(
      expect.objectContaining({ schema: 'public', caseId: 13 })
    )

    // SAVEPOINT must come AFTER the variant_count bookkeeping and BEFORE the
    // final COMMIT (Pass-3 HIGH #1 + Pass-4 HIGH #2).
    const savepointIdx = queries.indexOf('SAVEPOINT cohort_summary')
    const bookkeepingIdx = queries.findIndex(
      (q) => q.startsWith('UPDATE') && q.includes('variant_count')
    )
    expect(bookkeepingIdx).toBeGreaterThanOrEqual(0)
    expect(savepointIdx).toBeGreaterThan(bookkeepingIdx)
    expect(queries.lastIndexOf('COMMIT')).toBeGreaterThan(savepointIdx)

    expect(markStaleSpy).not.toHaveBeenCalled()
  })

  it('prepares the case before queueing for the summary write lock and upserts under it', async () => {
    const queries: string[] = []
    const client = makeClient(queries)
    prepareAddSpy.mockImplementationOnce(async (scope) => {
      await scope.client.query('-- prepareAdd')
    })
    refreshColumnMetasSpy.mockImplementationOnce(async (scope) => {
      await scope.client.query('-- refreshColumnMetas')
    })
    incrementalAddSpy.mockImplementationOnce(async (scope) => {
      await scope.client.query('-- incrementalAdd')
    })
    await runVcfSingleFile(client, [])

    const lockIndex = queries.findIndex((query) => query.includes('pg_try_advisory_xact_lock'))
    const index = (text: string): number => queries.indexOf(text)
    expect(lockIndex).toBeGreaterThan(0)
    // Lock-free: this case's aggregates and its column metadata.
    expect(index('SAVEPOINT cohort_prepare')).toBeGreaterThan(-1)
    expect(index('-- prepareAdd')).toBeGreaterThan(index('SAVEPOINT cohort_prepare'))
    expect(index('-- refreshColumnMetas')).toBeGreaterThan(index('-- prepareAdd'))
    expect(index('RELEASE SAVEPOINT cohort_prepare')).toBeLessThan(lockIndex)
    // Serialised: only the upserts into the shared tables.
    expect(index('-- incrementalAdd')).toBeGreaterThan(lockIndex)
    expect(incrementalAddSpy).toHaveBeenCalledWith(
      expect.objectContaining({ caseId: 13, prepared: true, includeProvisional: true })
    )
    // Still one publication transaction.
    const begin = queries.lastIndexOf('BEGIN')
    expect(begin).toBeLessThan(index('SAVEPOINT cohort_prepare'))
    expect(queries.slice(begin, queries.lastIndexOf('COMMIT'))).not.toContain('COMMIT')
  })

  it('publishes the case and marks the summary stale when preparing it fails', async () => {
    prepareAddSpy.mockRejectedValueOnce(new Error('boom in prepareAdd'))
    const queries: string[] = []
    const client = makeClient(queries)
    const messages: unknown[] = []
    await runVcfSingleFile(client, messages)

    expect(queries).toContain('ROLLBACK TO SAVEPOINT cohort_prepare')
    expect(incrementalAddSpy).not.toHaveBeenCalled()
    expect(markStaleSpy).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'post_import_summary_failed_case_13' })
    )
    expect(queries.some((query) => query.includes("import_status = 'ready'"))).toBe(true)
    expect(queries).toContain('COMMIT')
    expect(messages).toContainEqual(expect.objectContaining({ type: 'complete' }))
  })

  it('keeps the provisional case hidden and publishes derived bookkeeping atomically', async () => {
    const queries: string[] = []
    const client = makeClient(queries)
    const messages: unknown[] = []
    await runVcfSingleFile(client, messages)

    const countIndex = queries.findIndex(
      (query) => query.startsWith('UPDATE') && query.includes('variant_count')
    )
    const summaryIndex = queries.indexOf('SAVEPOINT cohort_summary')
    const readyIndex = queries.findIndex(
      (query) => query.startsWith('UPDATE') && query.includes("import_status = 'ready'")
    )

    expect(queries[countIndex]).toContain('"cases_all"')
    expect(readyIndex).toBeGreaterThan(summaryIndex)

    const publicationBeginIndex = queries.findLastIndex(
      (query, index) => index < countIndex && query === 'BEGIN'
    )
    const publicationCommitIndex = queries.findIndex(
      (query, index) => index > readyIndex && query === 'COMMIT'
    )

    expect(publicationBeginIndex).toBeGreaterThanOrEqual(0)
    expect(queries.slice(summaryIndex, readyIndex)).not.toContain('COMMIT')
    expect(publicationCommitIndex).toBeGreaterThan(readyIndex)

    const publicationQueries = queries.slice(publicationBeginIndex, publicationCommitIndex + 1)
    expect(publicationQueries).toContain('SAVEPOINT cohort_summary')
  })

  it('does not flip single-file visibility when cancellation arrives during final bookkeeping', async () => {
    const queries: string[] = []
    const client = makeClient(queries)
    let cancelledDuringBookkeeping = false
    const originalQuery = client.query
    client.query = vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      const result = await originalQuery(sql, params)
      if (text === 'RELEASE SAVEPOINT cohort_summary') {
        cancelledDuringBookkeeping = true
      }
      return result
    })
    const messages: unknown[] = []

    await runVcfSingleFile(client, messages, {
      isCancellationRequested: () => cancelledDuringBookkeeping
    })

    expect(queries.some((query) => query.includes("import_status = 'ready'"))).toBe(false)
    expect(queries).toContain('ROLLBACK')
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'complete',
        result: expect.objectContaining({
          errors: [POSTGRES_IMPORT_CANCELLATION_MESSAGE]
        })
      })
    )
  })

  it('reports a cancel that arrives while waiting for the summary lock as a cancel', async () => {
    const queries: string[] = []
    const client = makeClient(queries)
    let cancelledWhileWaiting = false
    const originalQuery = client.query
    client.query = vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      if (text.includes('pg_try_advisory_xact_lock')) {
        // Another import is publishing; the user cancels this one meanwhile.
        cancelledWhileWaiting = true
        return { rows: [{ locked: false }] }
      }
      return originalQuery(sql, params)
    })
    const messages: unknown[] = []

    await runVcfSingleFile(client, messages, {
      isCancellationRequested: () => cancelledWhileWaiting
    })

    expect(queries).toContain('ROLLBACK')
    expect(queries.some((query) => query.includes("import_status = 'ready'"))).toBe(false)
    // Not `{ type: 'error' }` with the lock's internal wording.
    expect(messages.some((m) => (m as { type: string }).type === 'error')).toBe(false)
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'complete',
        result: expect.objectContaining({
          errors: [POSTGRES_IMPORT_CANCELLATION_MESSAGE]
        })
      })
    )
  })

  it('rolls back single-file visibility when cancellation arrives before publication commit', async () => {
    const queries: string[] = []
    const client = makeClient(queries)
    let cancelledBeforeCommit = false
    const originalQuery = client.query
    client.query = vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      const result = await originalQuery(sql, params)
      if (text.startsWith('UPDATE') && text.includes("import_status = 'ready'")) {
        cancelledBeforeCommit = true
      }
      return result
    })
    const messages: unknown[] = []

    await runVcfSingleFile(client, messages, {
      isCancellationRequested: () => cancelledBeforeCommit
    })

    const readyIndex = queries.findIndex((query) => query.includes("import_status = 'ready'"))
    const firstTxnBoundaryAfterReady = queries.find(
      (query, index) => index > readyIndex && (query === 'COMMIT' || query === 'ROLLBACK')
    )
    expect(readyIndex).toBeGreaterThanOrEqual(0)
    expect(firstTxnBoundaryAfterReady).toBe('ROLLBACK')
    expect(
      queries.findIndex((query, index) => index > readyIndex && query === 'ROLLBACK')
    ).toBeGreaterThanOrEqual(0)
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'complete',
        result: expect.objectContaining({
          errors: [POSTGRES_IMPORT_CANCELLATION_MESSAGE]
        })
      })
    )
  })

  it('records the first file of a multi-file import as its source, as on SQLite', async () => {
    const client = makeClient([])
    const recorded: unknown[] = []
    const originalQuery = client.query
    client.query = vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      if (text.includes('case_data_info')) recorded.push(...(params ?? []))
      return originalQuery(sql, params)
    })
    const file = (filePath: string): object => ({
      filePath,
      variantType: 'snv-indel',
      annotationFormat: null,
      caller: null
    })
    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async () => Readable.from([fakeVariant]) as never,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 }),
        isCancellationRequested: () => false
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'multi-file',
        caseName: 'VCF case',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' },
        files: [file('/tmp/snv.vcf.gz'), file('/tmp/sv.vcf.gz')] as never
      },
      () => undefined
    )
    expect(recorded).toContain('snv.vcf.gz')
    expect(recorded).not.toContain('sv.vcf.gz')
  })

  it('does not flip multi-file visibility when cancellation arrives during final bookkeeping', async () => {
    const queries: string[] = []
    const client = makeClient(queries)
    let cancelledDuringBookkeeping = false
    const originalQuery = client.query
    client.query = vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      const result = await originalQuery(sql, params)
      if (text === 'RELEASE SAVEPOINT cohort_summary') {
        cancelledDuringBookkeeping = true
      }
      return result
    })
    const messages: unknown[] = []

    await runImport(
      {
        createClient: () => client as never,
        detectFormat: async () => ({ format: 'vcf', caseKey: '' }) as never,
        createVcfMappedStream: async () => Readable.from([fakeVariant]) as never,
        createMapperPipeline: async () => Readable.from([]),
        statFile: () => ({ size: 0 }),
        isCancellationRequested: () => cancelledDuringBookkeeping
      },
      {
        type: 'start',
        client: { connectionString: 'postgres://x' },
        schema: 'public',
        mode: 'multi-file',
        caseName: 'VCF case',
        vcfOptions: { selectedSample: 'NA12878', genomeBuild: 'GRCh38' },
        files: [
          {
            filePath: '/tmp/a.vcf.gz',
            variantType: 'snv-indel',
            annotationFormat: null,
            caller: null
          }
        ]
      },
      (m) => messages.push(m)
    )

    expect(queries.some((query) => query.includes("import_status = 'ready'"))).toBe(false)
    expect(queries).toContain('ROLLBACK')
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'complete',
        result: expect.objectContaining({
          errors: [POSTGRES_IMPORT_CANCELLATION_MESSAGE]
        })
      })
    )
  })

  it('never deletes work when the atomic publication commit outcome is uncertain', async () => {
    const queries: string[] = []
    const base = makeClient(queries)
    let commitCount = 0
    const originalQuery = base.query
    base.query = vi.fn(async (sql: string | { text: string }, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : sql.text
      if (text === 'COMMIT') {
        commitCount += 1
        // Commits: the provisional case, the one row batch, the publication.
        if (commitCount === 3) {
          queries.push(text)
          throw new Error('connection lost while publishing')
        }
      }
      return originalQuery(sql, params)
    })
    const messages: unknown[] = []

    await runVcfSingleFile(base, messages)

    expect(queries.some((query) => query.includes("import_status = 'ready'"))).toBe(true)
    expect(queries.some((query) => query.includes('DELETE FROM "public"."variants_all"'))).toBe(
      false
    )
    expect(queries.some((query) => query.includes('DELETE FROM "public"."cases_all"'))).toBe(false)
    expect(messages).toContainEqual(
      expect.objectContaining({ type: 'error', message: 'connection lost while publishing' })
    )
  })

  it('preserves variant_count on summary failure', async () => {
    incrementalAddSpy.mockRejectedValueOnce(new Error('boom in incrementalAdd'))
    const queries: string[] = []
    const client = makeClient(queries)
    const messages: unknown[] = []
    await runVcfSingleFile(client, messages)

    // Bookkeeping committed: the variant_count UPDATE ran before the savepoint
    // and survives the savepoint rollback.
    expect(queries.find((q) => q.startsWith('UPDATE') && q.includes('variant_count'))).toBeDefined()

    // Savepoint opened, then rolled back; the outer transaction still committed.
    expect(queries).toContain('SAVEPOINT cohort_summary')
    expect(queries).toContain('ROLLBACK TO SAVEPOINT cohort_summary')
    expect(queries).not.toContain('RELEASE SAVEPOINT cohort_summary')
    expect(queries).toContain('COMMIT')

    // markStale stays inside the same publication transaction so readers see
    // either the old snapshot or the ready case plus its stale marker.
    expect(markStaleSpy).toHaveBeenCalledTimes(1)
    expect(markStaleSpy).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'post_import_summary_failed_case_13' })
    )

    // Import still reports success — staleness lives in cohort_summary_state.
    const complete = messages.find(
      (m): m is { type: 'complete' } => (m as { type: string }).type === 'complete'
    )
    expect(complete).toBeDefined()
  })

  it('does not publish when summary maintenance and durable stale marking both fail', async () => {
    incrementalAddSpy.mockRejectedValueOnce(new Error('summary write failed'))
    markStaleSpy.mockRejectedValueOnce(new Error('stale marker failed'))
    const queries: string[] = []
    const client = makeClient(queries)
    const messages: unknown[] = []

    await runVcfSingleFile(client, messages)

    expect(queries).toContain('ROLLBACK TO SAVEPOINT cohort_summary')
    expect(queries.some((query) => query.includes("import_status = 'ready'"))).toBe(false)
    expect(queries.some((query) => query.includes('DELETE FROM "public"."cases_all"'))).toBe(true)
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'error',
        message: expect.stringMatching(/stale marker failed/)
      })
    )
  })

  it('ImportResult shape carries NO warnings field (Pass-4 HIGH #3)', async () => {
    incrementalAddSpy.mockRejectedValueOnce(new Error('boom'))
    const queries: string[] = []
    const client = makeClient(queries)
    const messages: unknown[] = []
    await runVcfSingleFile(client, messages)

    const complete = messages.find(
      (m): m is { type: 'complete'; result: Record<string, unknown> } =>
        (m as { type: string }).type === 'complete'
    )
    expect(complete).toBeDefined()
    expect(complete!.result).not.toHaveProperty('warnings')
    expect(Object.keys(complete!.result).sort()).toEqual(
      ['caseId', 'elapsed', 'errors', 'skipped', 'variantCount'].sort()
    )
  })
})
