/**
 * Announces changed annotations and tags, and what was changed about a case
 * (`case-events.ts`), to every signed-in user: cases are shared, and every role
 * may read them.
 *
 * The event only says where to look (`AnnotationChangeEvent`): never a comment,
 * a class or a name. A bulk change is one event, however many rows it has.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'

import { detectAnnotationChangeKind } from '../../main/ipc/handlers/annotations-logic'
import {
  ANY_ANNOTATION_CHANGED,
  WEB_CLIENT_ID_HEADER,
  type AnnotationChangeEvent
} from '../../shared/types/annotation-events'
import { ANY_CASE_CHANGED } from '../../shared/types/case-events'
import { CASE_CHANGES } from './case-events'
import type { WebEventHub } from './events'
import { WEB_EVENT_CASE_CHANGED, WEB_EVENT_VARIANTS_ANNOTATION_CHANGED } from './web-event-types'

type Updates = Record<string, unknown>
type Where = (args: never) => AnnotationChangeEvent

const rowTag: Where = ([caseId, variantId]: [number, number]) => ({
  caseId,
  variantId,
  kind: 'tag'
})
const tagList: Where = () => ({ caseId: null, variantId: null, kind: 'tag-list' })

function bulkKind({ tag_id: tagId, ...updates }: Updates): AnnotationChangeEvent['kind'] {
  if (tagId === undefined) return detectAnnotationChangeKind(updates)
  return Object.values(updates).some((value) => value !== undefined) ? 'any' : 'tag'
}

/** Every method that changes annotations or tags, and where the change is. */
const CHANGES: Record<string, Where | undefined> = {
  'annotations:upsertPerCase': ([caseId, variantId, updates]: [number, number, Updates]) => ({
    caseId,
    variantId,
    kind: detectAnnotationChangeKind(updates)
  }),
  'annotations:deletePerCase': ([caseId, variantId]: [number, number]) => ({
    caseId,
    variantId,
    kind: 'any'
  }),
  'annotations:batchUpsertPerCase': ([caseId, ids, updates]: [number, number[], Updates]) => ({
    caseId,
    variantId: ids.length === 1 ? ids[0] : null,
    kind: bulkKind(updates)
  }),
  'annotations:upsertGlobal': ([chr, pos, ref, alt, updates, genomeBuild]: [
    string,
    number,
    string,
    string,
    Updates,
    string
  ]) => ({
    caseId: null,
    variantId: null,
    kind: detectAnnotationChangeKind(updates),
    global: { chr, pos, ref, alt, genomeBuild }
  }),
  'annotations:deleteGlobal': ([chr, pos, ref, alt, genomeBuild]: [
    string,
    number,
    string,
    string,
    string
  ]) => ({
    caseId: null,
    variantId: null,
    kind: 'any',
    global: { chr, pos, ref, alt, genomeBuild }
  }),
  'tags:assignVariantTag': rowTag,
  'tags:removeVariantTag': rowTag,
  'tags:setVariantTags': rowTag,
  'tags:create': tagList,
  'tags:update': tagList,
  'tags:delete': tagList
}

/** A random id the browser tab made up; anything else is not passed on. */
function clientIdOf(request: FastifyRequest): string | undefined {
  const id = request.headers?.[WEB_CLIENT_ID_HEADER]
  return typeof id === 'string' && /^[\w-]{1,64}$/.test(id) ? id : undefined
}

/**
 * Runs the method and announces what it changed. This happens as soon as the
 * change is stored, so also when the audit entry that follows it fails.
 */
export function announcingChange(
  key: string,
  args: unknown[],
  request: FastifyRequest,
  reply: FastifyReply,
  events: Pick<WebEventHub, 'publishHint'>,
  invoke: () => Promise<unknown>
): () => Promise<unknown> {
  const annotations = CHANGES[key]
  const cases = CASE_CHANGES[key]
  if (annotations === undefined && cases === undefined) return invoke
  return async () => {
    const result = await invoke()
    if (reply.statusCode < 400) {
      const clientId = clientIdOf(request)
      const origin = clientId === undefined ? {} : { origin: clientId }
      if (annotations !== undefined) {
        events.publishHint(
          WEB_EVENT_VARIANTS_ANNOTATION_CHANGED,
          { ...annotations(args as never), ...origin },
          ANY_ANNOTATION_CHANGED
        )
      }
      if (cases !== undefined) {
        const change = cases(args as never, result)
        events.publishHint(WEB_EVENT_CASE_CHANGED, { ...change, ...origin }, ANY_CASE_CHANGED)
      }
    }
    return result
  }
}
