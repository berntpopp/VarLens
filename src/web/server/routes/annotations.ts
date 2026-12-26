import {
  BatchPerCaseAnnotationInputSchema,
  CaseVariantIdSchema,
  GlobalAnnotationUpdatesSchema,
  GlobalVariantCoordsSchema,
  PerCaseAnnotationUpdatesSchema,
  VariantCoordsSchema
} from '../../../shared/api/schemas/annotations'
import {
  batchUpsertPerCaseAnnotationViaSession,
  upsertGlobalAnnotationViaSession,
  upsertPerCaseAnnotationViaSession
} from '../../../main/ipc/handlers/annotations-logic'
import { expectedArgument, expectedByVariantArgument } from '../../../main/ipc/expected-argument'
import type { OverrideHandler } from './types'

// Changes are announced to every session by the dispatcher (annotation-events.ts).

export function buildAnnotationOverrides(): Record<string, OverrideHandler> {
  return {
    'annotations:getGlobal': {
      async handle(args, _request, reply, { session }) {
        const [chr, pos, ref, alt, genome_build] = args
        const validated = GlobalVariantCoordsSchema.safeParse({ chr, pos, ref, alt, genome_build })
        if (!validated.success) {
          reply.code(400)
          return { error: 'invalid-annotation-coordinates' }
        }
        return await session.getReadExecutor().execute({
          type: 'annotations:getGlobal',
          params: [validated.data]
        })
      }
    },

    'annotations:upsertGlobal': {
      async handle(args, _request, reply, { session }) {
        const [chr, pos, ref, alt, updates, genome_build, expected] = args
        const validatedCoords = GlobalVariantCoordsSchema.safeParse({
          chr,
          pos,
          ref,
          alt,
          genome_build
        })
        const validatedUpdates = GlobalAnnotationUpdatesSchema.safeParse(updates)
        if (!validatedCoords.success || !validatedUpdates.success) {
          reply.code(400)
          return { error: 'invalid-annotation-upsert' }
        }
        return await upsertGlobalAnnotationViaSession(
          validatedCoords.data,
          validatedUpdates.data,
          () => session,
          expectedArgument('annotations:upsertGlobal', expected)
        )
      }
    },

    'annotations:upsertPerCase': {
      async handle(args, _request, reply, { session }) {
        const [caseId, variantId, updates, expected] = args
        const validatedIds = CaseVariantIdSchema.safeParse({ caseId, variantId })
        const validatedUpdates = PerCaseAnnotationUpdatesSchema.safeParse(updates)
        if (!validatedIds.success || !validatedUpdates.success) {
          reply.code(400)
          return { error: 'invalid-per-case-annotation-upsert' }
        }
        return await upsertPerCaseAnnotationViaSession(
          validatedIds.data.caseId,
          validatedIds.data.variantId,
          validatedUpdates.data,
          () => session,
          expectedArgument('annotations:upsertPerCase', expected)
        )
      }
    },

    'annotations:batchUpsertPerCase': {
      async handle(args, _request, reply, { session }) {
        const [caseId, variantIds, updates, expected] = args
        const validated = BatchPerCaseAnnotationInputSchema.safeParse({
          caseId,
          variantIds,
          updates
        })
        if (!validated.success) {
          reply.code(400)
          return { error: 'invalid-batch-per-case-annotation-upsert' }
        }
        return await batchUpsertPerCaseAnnotationViaSession(
          validated.data.caseId,
          validated.data.variantIds,
          validated.data.updates,
          () => session,
          expectedByVariantArgument(expected)
        )
      }
    },

    'annotations:getForVariant': {
      async handle(args, _request, reply, { session }) {
        const [caseId, chr, pos, ref, alt] = args
        const validatedIds = CaseVariantIdSchema.shape.caseId.safeParse(caseId)
        const validatedCoords = VariantCoordsSchema.safeParse({ chr, pos, ref, alt })
        if (!validatedIds.success || !validatedCoords.success) {
          reply.code(400)
          return { error: 'invalid-annotation-query' }
        }
        return await session.getReadExecutor().execute({
          type: 'annotations:getForVariant',
          params: [validatedIds.data, validatedCoords.data]
        })
      }
    }
  }
}
