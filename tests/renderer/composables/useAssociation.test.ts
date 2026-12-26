/**
 * Unit tests for useAssociation composable
 *
 * Tests association API method delegation and case metadata loading.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { withSetup } from '../../utils/test-helpers'
import { createMockApi } from '../../utils/mock-api'
import { useAssociation } from '@renderer/composables/useAssociation'
import { UNGROUPED_CONSEQUENCE_TERMS } from '@renderer/utils/filters/offeredValues'
import { ErrorCode } from '../../../src/shared/types/errors'
import { installCapabilities } from '../helpers/capabilities'

// The capability store fails closed: install a desktop document.
beforeEach(() => installCapabilities())

vi.mock('../../../src/renderer/src/services/LogService', () => ({
  logService: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    critical: vi.fn()
  }
}))

describe('useAssociation', () => {
  let app: { unmount: () => void }

  beforeEach(() => {
    window.api = createMockApi()
  })

  afterEach(() => {
    if (app) app.unmount()
  })

  it('runAssociation calls api.cohort.runAssociation with config', async () => {
    const config = { test: 'fisher', caseIds: [1, 2] }
    const mockResult = { results: [], warnings: [] }
    window.api.cohort.runAssociation.mockResolvedValue(mockResult)

    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance

    const res = await result.runAssociation(config)
    expect(window.api.cohort.runAssociation).toHaveBeenCalledWith(config)
    expect(res).toBe(mockResult)
  })

  it('runAssociation throws SerializableError transport failures', async () => {
    const config = { test: 'fisher', caseIds: [1, 2] }
    window.api.cohort.runAssociation.mockResolvedValue({
      code: ErrorCode.DB_ERROR,
      message: 'Association failed',
      userMessage: 'Could not run association'
    })

    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance

    await expect(result.runAssociation(config)).rejects.toMatchObject({
      code: ErrorCode.DB_ERROR,
      userMessage: 'Could not run association'
    })
  })

  it('resumeAssociation is silent while nothing was found, and reports what then fails', async () => {
    const failure = { code: ErrorCode.FORBIDDEN, message: 'no', userMessage: 'Not allowed.' }
    window.api.cohort.resumeAssociation.mockResolvedValueOnce(failure)
    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance
    await expect(result.resumeAssociation(vi.fn())).resolves.toBeNull()

    window.api.cohort.resumeAssociation.mockImplementationOnce(async (onFound) => {
      onFound({ config: {} as never, progress: { completed: 0, total: 0 } })
      return failure
    })
    await expect(result.resumeAssociation(vi.fn())).rejects.toMatchObject(failure)
  })

  it('cancelAssociation calls api.cohort.cancelAssociation', () => {
    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance

    result.cancelAssociation()
    expect(window.api.cohort.cancelAssociation).toHaveBeenCalled()
  })

  it('onAssociationProgress registers callback and returns cleanup', () => {
    const cleanup = vi.fn()
    window.api.cohort.onAssociationProgress.mockReturnValue(cleanup)

    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance

    const cb = vi.fn()
    const unsub = result.onAssociationProgress(cb)
    expect(window.api.cohort.onAssociationProgress).toHaveBeenCalledWith(cb)

    unsub()
    expect(cleanup).toHaveBeenCalled()
  })

  it('loadCasesWithMetadata returns case info with cohort IDs', async () => {
    window.api.cases.list.mockResolvedValue([
      { id: 1, name: 'Case A' },
      { id: 2, name: 'Case B' }
    ])
    window.api.caseMetadata.listCohorts.mockResolvedValue([
      { id: 10, name: 'Controls' },
      { id: 20, name: 'Cases' }
    ])
    window.api.caseMetadata.getFullMetadata
      .mockResolvedValueOnce({
        metadata: { affected_status: 'affected', sex: 'male' },
        cohorts: [{ id: 20, name: 'Cases' }],
        hpoTerms: [],
        comments: [],
        metrics: [],
        dataInfo: null,
        externalIds: []
      })
      .mockResolvedValueOnce({
        metadata: { affected_status: 'unaffected', sex: 'female' },
        cohorts: [{ id: 10, name: 'Controls' }],
        hpoTerms: [],
        comments: [],
        metrics: [],
        dataInfo: null,
        externalIds: []
      })

    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance

    const data = await result.loadCasesWithMetadata()
    expect(data.cases).toHaveLength(2)
    expect(data.cases[0]).toEqual({
      id: 1,
      name: 'Case A',
      status: 'affected',
      sex: 'male',
      cohortIds: [20]
    })
    expect(data.cases[1]).toEqual({
      id: 2,
      name: 'Case B',
      status: 'unaffected',
      sex: 'female',
      cohortIds: [10]
    })
    expect(data.cohortGroups).toEqual([
      { id: 10, name: 'Controls' },
      { id: 20, name: 'Cases' }
    ])
  })

  it('loadCasesWithMetadata handles metadata failure gracefully', async () => {
    window.api.cases.list.mockResolvedValue([{ id: 1, name: 'Case A' }])
    window.api.caseMetadata.listCohorts.mockResolvedValue([])
    window.api.caseMetadata.getFullMetadata.mockRejectedValue(new Error('DB error'))

    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance

    const data = await result.loadCasesWithMetadata()
    expect(data.cases).toHaveLength(1)
    expect(data.cases[0]).toEqual({
      id: 1,
      name: 'Case A',
      status: null,
      sex: null,
      cohortIds: []
    })
  })

  it('loadCasesWithMetadata uses api.cases.query when available', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(window.api.cases as any).query = vi.fn().mockResolvedValue({
      data: [
        {
          id: 1,
          name: 'Case A',
          affected_status: 'affected',
          sex: 'male',
          cohort_ids: [20],
          genome_build: 'GRCh38',
          created_at: 2
        },
        {
          id: 2,
          name: 'Case B',
          affected_status: 'unaffected',
          sex: 'female',
          cohort_ids: [10],
          genome_build: 'GRCh37',
          created_at: 1
        }
      ],
      total_count: 2
    })
    window.api.caseMetadata.listCohorts.mockResolvedValue([
      { id: 10, name: 'Controls' },
      { id: 20, name: 'Cases' }
    ])

    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance

    const data = await result.loadCasesWithMetadata()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((window.api.cases as any).query).toHaveBeenCalledWith({
      limit: 1000,
      offset: 0,
      sort_by: 'name',
      sort_order: 'asc',
      _count_needed: false
    })
    expect(window.api.caseMetadata.getFullMetadata).not.toHaveBeenCalled()
    expect(data.cases).toEqual([
      {
        id: 1,
        name: 'Case A',
        status: 'affected',
        sex: 'male',
        cohortIds: [20],
        genomeBuild: 'GRCh38'
      },
      {
        id: 2,
        name: 'Case B',
        status: 'unaffected',
        sex: 'female',
        cohortIds: [10],
        genomeBuild: 'GRCh37'
      }
    ])
    expect(data.cohortGroups).toEqual([
      { id: 10, name: 'Controls' },
      { id: 20, name: 'Cases' }
    ])
  })

  it('loads every case of a database with more than one page of cases', async () => {
    const stored = Array.from({ length: 2500 }, (_, i) => ({
      id: i + 1,
      name: `case${String(i).padStart(5, '0')}`,
      created_at: 1000 + (i % 3)
    }))
    const query = vi.fn(({ limit, offset }: { limit: number; offset: number }) => {
      // A case imported while loading shifts the later pages by one row.
      const from = offset === 0 ? 0 : offset - 1
      return Promise.resolve({ data: stored.slice(from, from + limit), total_count: 2500 })
    })
    Object.assign(window.api.cases, { query })
    window.api.caseMetadata.listCohorts.mockResolvedValue([])

    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance
    const { cases } = await result.loadCasesWithMetadata()
    expect(cases).toHaveLength(2500)
    expect(new Set(cases.map((c) => c.id)).size).toBe(2500)
    // Newest first, as before.
    expect(cases[0]!.id % 3).toBe(0)
  })

  it('offers the single terms of the stored consequences', async () => {
    const getColumnMeta = vi.fn().mockResolvedValue([
      { key: 'consequence', dataType: 'text', distinctCount: 1, distinctValues: ['HIGH'] },
      {
        key: 'func',
        dataType: 'text',
        distinctCount: 2,
        distinctValues: ['missense_variant&splice_region_variant', 'missense_variant']
      }
    ])
    Object.assign(window.api.cohort, { getColumnMeta })
    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance
    expect(await result.loadConsequenceTerms()).toEqual([
      'missense_variant',
      'splice_region_variant'
    ])
  })

  it('offers the standard terms when the metadata lists none or fails', async () => {
    const [result, appInstance] = withSetup(() => useAssociation())
    app = appInstance
    const getColumnMeta = vi
      .fn()
      .mockResolvedValueOnce([{ key: 'func', dataType: 'text', distinctCount: 51 }])
      .mockRejectedValue(new Error('no metadata'))
    Object.assign(window.api.cohort, { getColumnMeta })
    // The list of the filter drawers.
    expect(await result.loadConsequenceTerms()).toEqual(UNGROUPED_CONSEQUENCE_TERMS)
    expect(await result.loadConsequenceTerms()).toEqual(UNGROUPED_CONSEQUENCE_TERMS)
  })
})
