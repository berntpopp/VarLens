/**
 * The compound-het filters of the cohort through the whole application, on both backends:
 * a trio is imported, put together as a family, changed and deleted. The index the cohort
 * reads (shared/sql/compound-het-index-sql.ts) fills by itself, and what the
 * cohort lists is what the child's own table shows, before and after.
 *
 * The PostgreSQL half runs with VARLENS_RUN_POSTGRES_E2E=1 and VARLENS_PG_URL.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { APP_BACKENDS, type AppBackend } from '../../utils/app-backends'
import { getDatabaseService } from '../../../src/main/database'
import { readableCompoundHetIndex } from '../../../src/main/database/compound-het-index'
import { triggerStartupRebuildIfNeeded } from '../../../src/main/ipc/handlers/cohort'
import { awaitCompoundHetFill } from '../../../src/main/storage/compound-het-fill'
import { readableCompoundHetIndex as readablePostgresIndex } from '../../../src/main/storage/postgres/compound-het-index-job'
import { COMPOUND_HET_MODES } from '../../../src/shared/sql/compound-het-index-sql'
import { unwrapIpcResult } from '../../../src/shared/types/errors'

/** The databases (path or schema) whose index began to be filled. */
const filled = vi.hoisted(() => [] as string[])
vi.mock('../../../src/main/storage/compound-het-fill', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/main/storage/compound-het-fill')>()
  const fillCompoundHetIndexFor: typeof actual.fillCompoundHetIndexFor = (
    search,
    database,
    rowsLeft,
    fill
  ) =>
    actual.fillCompoundHetIndexFor(search, database, rowsLeft, (stop) => {
      filled.push(database)
      return fill(stop)
    })
  return { ...actual, fillCompoundHetIndexFor }
})

type Site = [pos: number, gene: string, genotype: string, other?: string]

/** `other`: a second transcript in another gene. */
const vcf = (sites: Site[]): string =>
  [
    '##fileformat=VCFv4.2',
    '##reference=GRCh38',
    '##contig=<ID=chr1,length=248956422>',
    '##INFO=<ID=CSQ,Number=.,Type=String,Description="Format: Allele|Consequence|IMPACT|SYMBOL|Feature">',
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
    ...sites.map(([pos, gene, genotype, other]) => {
      const second = other === undefined ? '' : `,G|intron_variant|MODIFIER|${other}|T_${other}`
      const csq = `CSQ=G|missense_variant|MODERATE|${gene}|T_${gene}${second}`
      return ['chr1', pos, '.', 'A', 'G', '50', 'PASS', csq, 'GT', genotype].join('\t')
    })
  ].join('\n') + '\n'

const FATHER: Site[] = [
  [1000, 'PAIR', '0/1'],
  [2000, 'CIS', '0/1'],
  [2100, 'CIS', '0/1'],
  [3000, 'MOVES', '0/1']
]
const MOTHER: Site[] = [
  [1100, 'PAIR', '0/1'],
  [3100, 'ELSEWHERE', '0/1', 'MOVES']
]
const CHILD: Site[] = [
  ...FATHER,
  [1100, 'PAIR', '0/1'],
  [3100, 'ELSEWHERE', '0/1', 'MOVES'],
  [4000, 'ALONE', '0/1']
]

describe.each(APP_BACKENDS)('compound het from import to deletion: %s', (name, start) => {
  let app: AppBackend
  let dir: string
  let group: number
  const caseIds: Record<string, number> = {}

  const write = (file: string, sites: Site[]): string => {
    const path = join(dir, file)
    writeFileSync(path, vcf(sites))
    return path
  }
  const cohort = async (mode: string): Promise<number[]> => {
    const params = {
      genome_build: 'GRCh38' as const,
      inheritance_modes: [mode],
      sort_by: 'pos' as const,
      sort_order: 'asc' as const,
      limit: 100
    }
    const page = unwrapIpcResult(await app.api.cohort.getVariants(params))
    const total = unwrapIpcResult(
      await app.api.cohort.getVariants({ ...params, limit: 0, _count_needed: true })
    )
    expect(total.total_count).toBe(page.data.length)
    return page.data.map((row) => row.pos)
  }
  const child = async (mode: string): Promise<number[]> => {
    const filter = { inheritance_modes: [mode], analysis_group_id: group }
    const result = unwrapIpcResult(await app.api.variants.query(caseIds.child, filter, 0, 100))
    return result.data.map((row) => row.pos).sort((a, b) => a - b)
  }

  async function indexIsReadable(): Promise<boolean> {
    const database = filled.at(-1)
    if (database === undefined) return false
    await awaitCompoundHetFill(database)
    if (name.toLowerCase().includes('sqlite')) {
      const db = getDatabaseService().database
      return readableCompoundHetIndex(db, COMPOUND_HET_MODES) !== null
    }
    const pool = new Pool({ connectionString: process.env.VARLENS_PG_URL, max: 1 })
    try {
      return (await readablePostgresIndex(pool as never, database, COMPOUND_HET_MODES)) !== null
    } finally {
      await pool.end()
    }
  }

  /** The same answer from the carriers and from the index, and in the child's table. */
  async function expectPairs(positions: number[]): Promise<void> {
    expect(await cohort('compound_het')).toEqual(positions)
    expect(await indexIsReadable()).toBe(true)
    expect(await cohort('compound_het')).toEqual(positions)
    if (caseIds.child !== undefined) expect(await child('compound_het')).toEqual(positions)
  }

  async function expectPairsWithoutChild(): Promise<void> {
    delete caseIds.child
    await expectPairs([])
  }

  beforeAll(async () => {
    filled.length = 0
    dir = mkdtempSync(join(tmpdir(), 'varlens-app-compound-het-'))
    app = await start()
    // As the app does once a file is open.
    if (name.toLowerCase().includes('sqlite')) triggerStartupRebuildIfNeeded(getDatabaseService())
    for (const [role, sites] of Object.entries({ father: FATHER, mother: MOTHER, child: CHILD })) {
      caseIds[role] = (await app.importFile(write(`${role}.vcf`, sites), role)).caseId
    }
    const { analysisGroups } = app.api
    group = unwrapIpcResult(await analysisGroups.create({ name: 'Trio', groupType: 'family' })).id
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('is indexed after the import, before anybody searches', { timeout: 40_000 }, async () => {
    const isReadable = async (): Promise<void> => expect(await indexIsReadable()).toBe(true)
    await vi.waitFor(isReadable, { timeout: 30_000, interval: 500 })
  })

  it('pairs without a family, then with one', async () => {
    const candidates = [1000, 1100, 2000, 2100]
    expect(await cohort('candidate_compound_het')).toEqual(candidates)
    expect(await indexIsReadable()).toBe(true)
    expect(await cohort('candidate_compound_het')).toEqual(candidates)
    await expectPairs([])

    const { analysisGroups } = app.api
    for (const [role, member] of Object.entries({
      proband: { caseId: caseIds.child, affectedStatus: 'affected' },
      father: { caseId: caseIds.father },
      mother: { caseId: caseIds.mother }
    })) {
      unwrapIpcResult(await analysisGroups.addMember({ groupId: group, role, ...member }))
    }
    await expectPairs([1000, 1100])
  })

  it('a transcript in another gene makes a pair', async () => {
    const row = unwrapIpcResult(await app.api.variants.query(caseIds.child, {}, 0, 100)).data.find(
      ({ pos }) => pos === 3100
    )!
    unwrapIpcResult(await app.api.transcripts.switch(row.id, 'T_MOVES'))
    await expectPairs([1000, 1100, 3000, 3100])
  })

  it('a child overwritten by an import has no family until it is put back', async () => {
    const file = write('child.vcf', CHILD.slice(0, 5))
    expect(await app.batchImport([file], 'overwrite')).toMatchObject({ succeeded: 1 })
    await expectPairsWithoutChild()
    const cases = unwrapIpcResult(await app.api.cases.list())
    caseIds.child = cases.find((c) => c.name === 'child')!.id
    unwrapIpcResult(
      await app.api.analysisGroups.addMember({
        groupId: group,
        caseId: caseIds.child,
        role: 'proband',
        affectedStatus: 'affected'
      })
    )
    await expectPairs([1000, 1100])
  })

  it('a deleted case takes its pairs along', async () => {
    unwrapIpcResult(await app.api.cases.delete(caseIds.child))
    await expectPairsWithoutChild()
    expect(await cohort('candidate_compound_het')).toEqual([2000, 2100])
  })
})
