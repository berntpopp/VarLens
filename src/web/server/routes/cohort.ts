import type { FastifyRequest } from 'fastify'

import {
  CohortCarriersParamsSchema,
  CohortSearchParamsSchema
} from '../../../shared/api/schemas/cohort'
import {
  getCohortVariantsViaSession,
  getCohortColumnMetaViaSession,
  getCohortSummaryViaSession,
  getCohortCarriersViaSession,
  getCohortGeneBurdenViaSession,
  getCohortSummaryStatusViaSession
} from '../../../main/ipc/handlers/cohort-logic'
import type { AssociationConfig, AssociationResults } from '../../../main/statistics/types'
import { ErrorCode } from '../../../shared/types/errors'
import { AssociationConfigSchema } from '../../../shared/types/ipc-schemas'
import {
  assertDisjointGroups,
  cancelOwnAssociation,
  runAssociationInProcess
} from '../../../main/ipc/handlers/association-logic'
import {
  AssociationBusyError,
  AssociationInterruptedError
} from '../association/web-association-runs'
import { recordRunAudit } from '../audit'
import { associationRuns } from '../web-runs'
import { acceptRun, runStatusHandler, type RunEnd } from './accept-run'
import { badRequest, serviceNotConfigured } from './common'
import type { DispatcherDeps, OverrideHandler } from './types'

const ASSOCIATION_KEY = 'cohort:runAssociation'

/** What a page that did not start the run needs to show it. */
interface AssociationRunDetails {
  config: AssociationConfig
  progress: { completed: number; total: number }
  cancelled: boolean
}

/** Like every audited call, an analysis has no result without its audit row. */
async function auditedAssociation(
  work: Promise<AssociationResults>,
  details: AssociationRunDetails,
  { log }: FastifyRequest,
  deps: DispatcherDeps
): Promise<RunEnd<AssociationResults>> {
  let result: AssociationResults
  try {
    result = await work
  } catch (error) {
    const outcome = error instanceof AssociationInterruptedError ? 'cancelled' : 'failed'
    await recordRunAudit(deps, log, { key: ASSOCIATION_KEY, outcome })
    throw error
  }
  const problem = await recordRunAudit(
    deps,
    log,
    { key: ASSOCIATION_KEY, ...(details.cancelled ? { outcome: 'cancelled' } : {}) },
    'The analysis finished, but its audit entry could not be written. Tell your administrator.'
  )
  if (problem === undefined) return { result }
  const body = { code: ErrorCode.UNKNOWN, message: 'audit row missing', userMessage: problem }
  return { failure: { status: 500, body } }
}

export function buildCohortOverrides(): Record<string, OverrideHandler> {
  return {
    'cohort:getVariants': {
      async handle(args, _request, reply, { session }) {
        const [params] = args
        const validated = CohortSearchParamsSchema.safeParse(params)
        if (!validated.success) {
          reply.code(400)
          return { error: 'invalid-cohort-params', message: 'Invalid cohort search parameters' }
        }

        return await getCohortVariantsViaSession(validated.data, () => session)
      }
    },

    'cohort:getColumnMeta': {
      async handle(_args, _request, _reply, { session }) {
        return await getCohortColumnMetaViaSession(() => session)
      }
    },

    'cohort:getSummary': {
      async handle(_args, _request, _reply, { session }) {
        return await getCohortSummaryViaSession(() => session)
      }
    },

    'cohort:getSummaryStatus': {
      async handle(_args, _request, _reply, { session }) {
        return await getCohortSummaryStatusViaSession(() => session)
      }
    },

    // Gene-burden association on Postgres: same contingency builder, tests
    // and FDR as desktop, run in-process per user (src/web/server/association/).
    'cohort:runAssociation': {
      async handle(args, request, reply, deps) {
        const runs = deps.association
        const userId = request.session?.user?.id
        if (runs === undefined || userId === undefined) {
          return serviceNotConfigured(reply, 'cohort association')
        }
        const parsed = AssociationConfigSchema.safeParse(args[0])
        if (!parsed.success) {
          return badRequest(reply, 'invalid-association-config', 'Invalid association parameters')
        }
        const details: AssociationRunDetails = {
          config: parsed.data,
          progress: { completed: 0, total: 0 },
          cancelled: false
        }
        // A refusal answers this call; what goes wrong later is the outcome of the run.
        const start = (): Promise<RunEnd<AssociationResults>> => {
          assertDisjointGroups(parsed.data)
          runs.assertFree(userId)
          const work = runs.run(userId, async ({ signal, readGenes, onProgress }) => {
            const result = await runAssociationInProcess(parsed.data, readGenes, {
              signal,
              onProgress: (progress) => {
                details.progress = progress
                onProgress(progress)
              }
            })
            // Read before anything else can cancel: an aborted run has no results.
            details.cancelled = signal.aborted
            return result
          })
          return auditedAssociation(work, details, request, deps)
        }
        try {
          return await acceptRun(
            { key: ASSOCIATION_KEY, runs: associationRuns, runId: args[1], details, start },
            request,
            reply,
            deps
          )
        } catch (error) {
          if (error instanceof AssociationBusyError) {
            reply.code(409)
            return { error: 'association-running', message: error.message }
          }
          if (error instanceof Error && error.message.startsWith('Groups overlap')) {
            return badRequest(reply, 'association-groups-overlap', error.message)
          }
          throw error
        }
      }
    },

    // Web only: where an analysis stands, and its result (one row per gene). Without a run id:
    // the settings of the user's latest one, for a page that did not start it.
    'cohort:associationStatus': runStatusHandler(associationRuns),

    // Cancels only the caller's own run; resolves like desktop (void).
    'cohort:cancelAssociation': {
      handle(_args, request, reply, deps) {
        const userId = request.session?.user?.id
        if (deps.association === undefined || userId === undefined) {
          return serviceNotConfigured(reply, 'cohort association')
        }
        cancelOwnAssociation(deps.association, userId)
        return null
      }
    },

    'cohort:getCarriers': {
      async handle(args, _request, reply, { session }) {
        const validated = CohortCarriersParamsSchema.safeParse(args[0])
        if (!validated.success) {
          reply.code(400)
          return { error: 'invalid-carrier-params', message: 'Invalid carrier query parameters' }
        }

        return await getCohortCarriersViaSession(validated.data, () => session)
      }
    },

    'cohort:getGeneBurden': {
      async handle(_args, _request, _reply, { session }) {
        return await getCohortGeneBurdenViaSession(() => session)
      }
    }
  }
}
