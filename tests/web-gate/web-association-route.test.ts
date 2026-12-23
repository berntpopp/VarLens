import { describe, expect, test, vi } from 'vitest'

import { buildDispatcher } from '../../src/web/server/dispatcher'
import type { DispatcherDeps } from '../../src/web/server/dispatcher'
import { WebAssociationRuns } from '../../src/web/server/association/web-association-runs'
import { InvalidParametersError } from '../../src/main/ipc/errors'
import { allRunsEnded } from '../../src/web/server/web-runs'
import { makeDeps } from './helpers/dispatcher-adapters'

/**
 * Cohort association in web mode (parity PR-W13): runs per user, progress on
 * the caller's SSE stream, cancel only stops the caller's own run. The call is
 * answered at once; the result is read with `cohort:associationStatus`.
 */
const CONFIG = {
  groupA_ids: [1, 2],
  groupB_ids: [3, 4],
  primary_test: 'fisher',
  weight_scheme: 'uniform',
  covariates: [],
  filters: {},
  max_threads: 4
}

function sampleBatch() {
  const sample = (group: 0 | 1) => ({ group, covariate_values: [] })
  return {
    info: {
      total_genes: 1,
      samples: [sample(1), sample(1), sample(0), sample(0)],
      notes: { non_autosomal_variants: 2 }
    },
    genes: [
      {
        gene_symbol: 'GENE1',
        groupA_carrier_count: 2,
        groupA_non_carrier_count: 0,
        groupB_carrier_count: 0,
        groupB_non_carrier_count: 2,
        sites_excluded: { missing_call: 0, conflicting_calls: 0, no_called_alleles: 0 },
        variant_mafs: [0.25],
        variant_cadds: [null],
        calls: Uint32Array.of(0, 0, 1, 1, 0, 1)
      }
    ]
  }
}

function harness(
  batches = vi.fn(async function* () {
    yield sampleBatch()
  })
) {
  const base = makeDeps()
  const publish = vi.fn()
  const association = new WebAssociationRuns({ builder: { batches }, events: { publish } })
  const deps = { ...base.deps, association } as DispatcherDeps
  const { overrides } = buildDispatcher(deps)
  const call = async (key: string, args: unknown[], userId = 7) => {
    const reply = { code: vi.fn() }
    const user = { id: userId, username: `u${userId}`, role: 'user' }
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
    const request = { session: { user }, log }
    const result = await overrides[key].handle(args, request as never, reply as never, deps)
    return { result, reply }
  }
  /** The outcome of a run: its result, or the error it ended with. */
  const outcome = async (accepted: unknown, userId = 7): Promise<unknown> => {
    const { runId } = accepted as { runId: string }
    return await vi.waitFor(async () => {
      const { result } = await call('cohort:associationStatus', [runId], userId)
      const { state, ...end } = result as { state: string; result?: unknown; error?: unknown }
      expect(state).not.toBe('running')
      return end.result ?? end.error
    })
  }
  return {
    call,
    outcome,
    publish,
    batches,
    association,
    audit: base.writeExecute,
    events: base.deps.events.publish
  }
}

describe('web cohort association', () => {
  test('runs on the server and returns FDR-corrected results', async () => {
    const { call, outcome, publish, batches } = harness()
    const { result, reply } = await call('cohort:runAssociation', [CONFIG])
    expect(reply.code).not.toHaveBeenCalled()
    expect(result).toEqual({ accepted: true, runId: expect.any(String) })
    const body = (await outcome(result)) as {
      results: Array<{ gene_symbol: string; q_value: number | null }>
      non_autosomal_variants: number
    }
    expect(batches).toHaveBeenCalledWith([1, 2], [3, 4], {}, [])
    expect(body.results.map((r) => r.gene_symbol)).toEqual(['GENE1'])
    expect(body.results[0].q_value).not.toBeNull()
    expect(body.non_autosomal_variants).toBe(2)
    expect(publish).toHaveBeenCalledWith(7, 'cohort:geneBurdenProgress', {
      completed: 1,
      total: 1
    })
  })

  test('invalid config 400, overlapping groups 400', async () => {
    const { call } = harness()
    expect((await call('cohort:runAssociation', [{}])).reply.code).toHaveBeenCalledWith(400)
    const overlap = await call('cohort:runAssociation', [{ ...CONFIG, groupB_ids: [2, 3] }])
    expect(overlap.reply.code).toHaveBeenCalledWith(400)
    expect(overlap.result).toMatchObject({ error: 'association-groups-overlap' })

    const mixedBuild = harness(
      // eslint-disable-next-line require-yield
      vi.fn(async function* (): AsyncGenerator<never> {
        throw new InvalidParametersError(
          'Mixed genome builds: hg19 and hg38',
          'Mixed genome builds: hg19 and hg38'
        )
      })
    )
    // Only found while the data is read: the outcome of the run.
    const mixed = await mixedBuild.call('cohort:runAssociation', [CONFIG])
    expect(await mixedBuild.outcome(mixed.result)).toMatchObject({
      code: 'INVALID_PARAMETERS',
      userMessage: expect.stringContaining('Mixed genome builds')
    })
    expect(auditedOutcomes(mixedBuild.audit)).toEqual([
      { success: false, method: 'cohort:runAssociation', outcome: 'failed' }
    ])
  })

  test('a second run for the same user is refused; cancel stops only the caller', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const batches = vi.fn(async function* () {
      await gate
      yield sampleBatch()
    })
    const { call, outcome, audit } = harness(batches)

    const first = await call('cohort:runAssociation', [CONFIG], 7)
    const second = await call('cohort:runAssociation', [CONFIG], 7)
    expect(second.reply.code).toHaveBeenCalledWith(409)

    // Another user's cancel does not touch user 7's run.
    await call('cohort:cancelAssociation', [], 8)
    await call('cohort:cancelAssociation', [], 7)
    release()
    const done = (await outcome(first.result)) as { results: unknown[]; warnings: string[] }
    expect(done.results).toEqual([])
    expect(done.warnings).toEqual(['Analysis cancelled'])
    expect(auditedOutcomes(audit)).toEqual([
      { success: false, method: 'cohort:runAssociation', outcome: 'cancelled' }
    ])
  })

  test.each([
    ['the audit store can be written', false],
    ['the audit store hangs too', true]
  ])('server shutdown while the database blocks the analysis: %s', async (_name, hangs) => {
    const batches = vi.fn(async function* () {
      await new Promise(() => undefined)
      yield sampleBatch()
    })
    const { call, audit, association } = harness(batches)
    if (hangs) audit.mockReturnValue(new Promise(() => undefined) as never)
    await call('cohort:runAssociation', [CONFIG], 71)
    association.cancelAll(10)
    expect(await allRunsEnded(300)).toEqual(
      hangs ? [{ operation: 'burden analysis', userId: 71 }] : []
    )
    expect(auditedOutcomes(audit)).toEqual([
      { success: false, method: 'cohort:runAssociation', outcome: 'cancelled' }
    ])
  })

  test('the result is read by its owner, and the event only says that it is there', async () => {
    const { call, outcome, events, audit } = harness()
    const { result } = await call('cohort:runAssociation', [CONFIG, 'run-1'])
    expect(result).toEqual({ accepted: true, runId: 'run-1' })
    // The same call delivered twice is one analysis.
    expect((await call('cohort:runAssociation', [CONFIG, 'run-1'])).result).toEqual(result)
    expect((await call('cohort:associationStatus', ['run-1'], 8)).result).toEqual({
      state: 'unknown'
    })
    expect(await outcome(result)).toMatchObject({ results: [{ gene_symbol: 'GENE1' }] })
    expect(events).toHaveBeenCalledWith(7, 'cohort:associationComplete', { runId: 'run-1' })
    expect(auditedOutcomes(audit)).toEqual([{ success: true, method: 'cohort:runAssociation' }])
  })
})

function auditedOutcomes(writeExecute: ReturnType<typeof makeDeps>['writeExecute']): unknown[] {
  return writeExecute.mock.calls
    .map(([task]) => task as { type: string; params: Array<{ new_value: unknown }> })
    .filter((task) => task.type === 'audit:append')
    .map((task) => task.params[0].new_value)
}
