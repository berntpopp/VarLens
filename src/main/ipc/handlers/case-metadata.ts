import { wrapHandler } from '../errorHandler'
import { expectedArgument } from '../expected-argument'
import { InvalidParametersError } from '../errors'
import type { HandlerDependencies } from '../types'
import { CaseIdSchema } from '../../../shared/types/ipc-schemas'
import {
  CohortIdSchema,
  MetadataUpsertSchema,
  CohortCreateSchema,
  CohortUpdateSchema,
  CaseCohortAssignSchema,
  CaseSetCohortsSchema,
  HpoTermAssignSchema,
  HpoTermRemoveSchema,
  DataInfoUpsertSchema,
  ExternalIdUpsertSchema,
  ExternalIdDeleteSchema
} from '../../../shared/api/schemas/case-metadata'
import { identifierProblem } from '../../../shared/api/schemas/identifier'
import { mainLogger } from '../../services/MainLogger'
import {
  getMetadata,
  upsertMetadata,
  listCohorts,
  createCohort,
  updateCohort,
  deleteCohort,
  assignCohort,
  removeCohort,
  setCohorts,
  assignHpoTerm,
  removeHpoTerm,
  getDataInfo,
  upsertDataInfo,
  listExternalIds,
  upsertExternalId,
  deleteExternalId,
  distinctHpoTerms,
  distinctPlatforms,
  distinctExternalIdTypes,
  getFullMetadata
} from './case-metadata-logic'

/**
 * Case Metadata IPC handlers
 *
 * Channels: case-metadata:get, case-metadata:upsert, case-metadata:listCohorts,
 *           case-metadata:createCohort, case-metadata:updateCohort, case-metadata:deleteCohort,
 *           case-metadata:assignCohort, case-metadata:removeCohort, case-metadata:setCohorts,
 *           case-metadata:assignHpoTerm, case-metadata:removeHpoTerm, case-metadata:getDataInfo, case-metadata:upsertDataInfo,
 *           case-metadata:listExternalIds, case-metadata:upsertExternalId, case-metadata:deleteExternalId,
 *           case-metadata:distinctHpoTerms, case-metadata:distinctPlatforms,
 *           case-metadata:distinctExternalIdTypes, case-metadata:getFullMetadata
 */
export function registerCaseMetadataHandlers({ ipcMain, getDbManager }: HandlerDependencies): void {
  const getSession = () => getDbManager().getCurrentSession()

  // ============================================================
  // Case Metadata Handlers
  // ============================================================

  ipcMain.handle('case-metadata:get', async (_event, caseId: unknown) => {
    return wrapHandler(async () => {
      const validated = CaseIdSchema.safeParse(caseId)
      if (!validated.success) {
        mainLogger.error(
          `Invalid case-metadata:get params: ${validated.error.message}`,
          'case-metadata'
        )
        throw new Error('Invalid parameters')
      }
      return getMetadata(validated.data, getSession)
    })
  })

  ipcMain.handle(
    'case-metadata:upsert',
    async (_event, caseId: unknown, updates: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validatedId = CaseIdSchema.safeParse(caseId)
        if (!validatedId.success) {
          mainLogger.error(
            `Invalid case-metadata:upsert caseId: ${validatedId.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        const validatedUpdates = MetadataUpsertSchema.safeParse(updates)
        if (!validatedUpdates.success) {
          mainLogger.error(
            `Invalid case-metadata:upsert updates: ${validatedUpdates.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return upsertMetadata(
          validatedId.data,
          validatedUpdates.data,
          getSession,
          expectedArgument('case-metadata:upsert', expected)
        )
      })
    }
  )

  // ============================================================
  // Cohort Group Handlers
  // ============================================================

  ipcMain.handle('case-metadata:listCohorts', async () => {
    return wrapHandler(async () => {
      return listCohorts(getSession)
    })
  })

  ipcMain.handle(
    'case-metadata:createCohort',
    async (_event, name: unknown, description?: unknown) => {
      return wrapHandler(async () => {
        const validated = CohortCreateSchema.safeParse({ name, description })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:createCohort params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }
        return createCohort(validated.data, getSession)
      })
    }
  )

  ipcMain.handle(
    'case-metadata:updateCohort',
    async (_event, cohortId: unknown, updates: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validatedId = CohortIdSchema.safeParse(cohortId)
        if (!validatedId.success) {
          mainLogger.error(
            `Invalid case-metadata:updateCohort cohortId: ${validatedId.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        const validatedUpdates = CohortUpdateSchema.safeParse(updates)
        if (!validatedUpdates.success) {
          mainLogger.error(
            `Invalid case-metadata:updateCohort updates: ${validatedUpdates.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return updateCohort(
          validatedId.data,
          validatedUpdates.data,
          getSession,
          expectedArgument('case-metadata:updateCohort', expected)
        )
      })
    }
  )

  ipcMain.handle(
    'case-metadata:deleteCohort',
    async (_event, cohortId: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validatedId = CohortIdSchema.safeParse(cohortId)
        if (!validatedId.success) {
          mainLogger.error(
            `Invalid case-metadata:deleteCohort cohortId: ${validatedId.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return deleteCohort(
          validatedId.data,
          getSession,
          expectedArgument('case-metadata:deleteCohort', expected)
        )
      })
    }
  )

  // ============================================================
  // Case-Cohort Link Handlers
  // ============================================================

  ipcMain.handle(
    'case-metadata:assignCohort',
    async (_event, caseId: unknown, cohortId: unknown) => {
      return wrapHandler(async () => {
        const validated = CaseCohortAssignSchema.safeParse({ caseId, cohortId })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:assignCohort params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return assignCohort(validated.data.caseId, validated.data.cohortId, getSession)
      })
    }
  )

  ipcMain.handle(
    'case-metadata:removeCohort',
    async (_event, caseId: unknown, cohortId: unknown) => {
      return wrapHandler(async () => {
        const validated = CaseCohortAssignSchema.safeParse({ caseId, cohortId })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:removeCohort params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return removeCohort(validated.data.caseId, validated.data.cohortId, getSession)
      })
    }
  )

  ipcMain.handle(
    'case-metadata:setCohorts',
    async (_event, caseId: unknown, cohortIds: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validated = CaseSetCohortsSchema.safeParse({ caseId, cohortIds })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:setCohorts params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return setCohorts(
          validated.data.caseId,
          validated.data.cohortIds,
          getSession,
          expectedArgument('case-metadata:setCohorts', expected)
        )
      })
    }
  )

  // ============================================================
  // HPO Term Handlers
  // ============================================================

  ipcMain.handle(
    'case-metadata:assignHpoTerm',
    async (
      _event,
      caseId: unknown,
      hpoId: unknown,
      hpoLabel: unknown,
      flags: unknown,
      expected: unknown
    ) => {
      return wrapHandler(async () => {
        const validated = HpoTermAssignSchema.safeParse({
          caseId,
          hpoId,
          hpoLabel,
          flags: flags ?? undefined
        })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:assignHpoTerm params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new InvalidParametersError('Invalid parameters', identifierProblem(validated.error))
        }

        return assignHpoTerm(
          validated.data.caseId,
          validated.data.hpoId,
          validated.data.hpoLabel,
          getSession,
          validated.data.flags,
          expectedArgument('case-metadata:assignHpoTerm', expected)
        )
      })
    }
  )

  ipcMain.handle(
    'case-metadata:removeHpoTerm',
    async (_event, caseId: unknown, hpoId: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validated = HpoTermRemoveSchema.safeParse({ caseId, hpoId })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:removeHpoTerm params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return removeHpoTerm(
          validated.data.caseId,
          validated.data.hpoId,
          getSession,
          expectedArgument('case-metadata:removeHpoTerm', expected)
        )
      })
    }
  )

  // ============================================================
  // Case Data Info Handlers
  // ============================================================

  ipcMain.handle('case-metadata:getDataInfo', async (_event, caseId: unknown) => {
    return wrapHandler(async () => {
      const validated = CaseIdSchema.safeParse(caseId)
      if (!validated.success) {
        mainLogger.error(
          `Invalid case-metadata:getDataInfo params: ${validated.error.message}`,
          'case-metadata'
        )
        throw new Error('Invalid parameters')
      }
      return getDataInfo(validated.data, getSession)
    })
  })

  ipcMain.handle(
    'case-metadata:upsertDataInfo',
    async (_event, caseId: unknown, updates: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validatedId = CaseIdSchema.safeParse(caseId)
        if (!validatedId.success) {
          mainLogger.error(
            `Invalid case-metadata:upsertDataInfo caseId: ${validatedId.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        const validatedUpdates = DataInfoUpsertSchema.safeParse(updates)
        if (!validatedUpdates.success) {
          mainLogger.error(
            `Invalid case-metadata:upsertDataInfo updates: ${validatedUpdates.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return upsertDataInfo(
          validatedId.data,
          validatedUpdates.data,
          getSession,
          expectedArgument('case-metadata:upsertDataInfo', expected)
        )
      })
    }
  )

  // ============================================================
  // Case External IDs Handlers
  // ============================================================

  ipcMain.handle('case-metadata:listExternalIds', async (_event, caseId: unknown) => {
    return wrapHandler(async () => {
      const validated = CaseIdSchema.safeParse(caseId)
      if (!validated.success) {
        mainLogger.error(
          `Invalid case-metadata:listExternalIds params: ${validated.error.message}`,
          'case-metadata'
        )
        throw new Error('Invalid parameters')
      }
      return listExternalIds(validated.data, getSession)
    })
  })

  ipcMain.handle(
    'case-metadata:upsertExternalId',
    async (_event, caseId: unknown, idType: unknown, idValue: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validated = ExternalIdUpsertSchema.safeParse({ caseId, idType, idValue })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:upsertExternalId params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new InvalidParametersError('Invalid parameters', identifierProblem(validated.error))
        }

        return upsertExternalId(
          validated.data.caseId,
          validated.data.idType,
          validated.data.idValue,
          getSession,
          expectedArgument('case-metadata:upsertExternalId', expected)
        )
      })
    }
  )

  ipcMain.handle(
    'case-metadata:deleteExternalId',
    async (_event, caseId: unknown, idType: unknown, expected: unknown) => {
      return wrapHandler(async () => {
        const validated = ExternalIdDeleteSchema.safeParse({ caseId, idType })
        if (!validated.success) {
          mainLogger.error(
            `Invalid case-metadata:deleteExternalId params: ${validated.error.message}`,
            'case-metadata'
          )
          throw new Error('Invalid parameters')
        }

        return deleteExternalId(
          validated.data.caseId,
          validated.data.idType,
          getSession,
          expectedArgument('case-metadata:deleteExternalId', expected)
        )
      })
    }
  )

  // ============================================================
  // Distinct Lookups
  // ============================================================

  ipcMain.handle('case-metadata:distinctHpoTerms', async () => {
    return wrapHandler(async () => {
      return distinctHpoTerms(getSession)
    })
  })

  ipcMain.handle('case-metadata:distinctPlatforms', async () => {
    return wrapHandler(async () => {
      return distinctPlatforms(getSession)
    })
  })

  ipcMain.handle('case-metadata:distinctExternalIdTypes', async () => {
    return wrapHandler(async () => {
      return distinctExternalIdTypes(getSession)
    })
  })

  // ============================================================
  // Convenience Handlers
  // ============================================================

  ipcMain.handle('case-metadata:getFullMetadata', async (_event, caseId: unknown) => {
    return wrapHandler(async () => {
      const validated = CaseIdSchema.safeParse(caseId)
      if (!validated.success) {
        mainLogger.error(
          `Invalid case-metadata:getFullMetadata params: ${validated.error.message}`,
          'case-metadata'
        )
        throw new Error('Invalid parameters')
      }
      return getFullMetadata(validated.data, getSession)
    })
  })
}
