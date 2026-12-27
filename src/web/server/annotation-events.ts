/**
 * Announces changed annotations, tags and transcripts, and what was changed about a case
 * (`case-events.ts`), to every signed-in user: cases are shared, and every role
 * may read them.
 *
 * The event only says where to look (`AnnotationChangeEvent`): never a comment,
 * a class or a name. A bulk change is one event for each kind, however many rows it has.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'

import { annotationChangeKinds } from '../../main/ipc/handlers/annotations-logic'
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
type Where = (args: never, result: unknown) => AnnotationChangeEvent[]

/** One event for each kind that the save touched, so that no list is marked for another's sake. */
const forKinds = (
  { tag_id: tagId, ...updates }: Updates,
  at: Omit<AnnotationChangeEvent, 'kind'>
): AnnotationChangeEvent[] =>
  [...annotationChangeKinds(updates), ...(tagId === undefined ? [] : (['tag'] as const))].map(
    (kind) => ({ ...at, kind })
  )

const rowTag: Where = ([caseId, variantId]: [number, number]) => [
  { caseId, variantId, kind: 'tag' }
]
const tagList: Where = () => [{ caseId: null, variantId: null, kind: 'tag-list' }]
const transcript: Where = ([variantId]: [number], result) => [
  {
    caseId: (result as { caseId?: number } | null)?.caseId ?? null,
    variantId,
    kind: 'transcript'
  }
]

/** Every method that changes annotations, tags or a selected transcript, and where the change is. */
export const ANNOTATION_CHANGES: Record<string, Where | undefined> = {
  'annotations:upsertPerCase': ([caseId, variantId, updates]: [number, number, Updates]) =>
    forKinds(updates, { caseId, variantId }),
  'annotations:batchUpsertPerCase': ([caseId, ids, updates]: [number, number[], Updates]) =>
    forKinds(updates, { caseId, variantId: ids.length === 1 ? ids[0] : null }),
  'annotations:upsertGlobal': ([chr, pos, ref, alt, updates, genomeBuild]: [
    string,
    number,
    string,
    string,
    Updates,
    string
  ]) =>
    forKinds(updates, {
      caseId: null,
      variantId: null,
      global: { chr, pos, ref, alt, genomeBuild }
    }),
  'tags:assignVariantTag': rowTag,
  'tags:removeVariantTag': rowTag,
  'tags:setVariantTags': rowTag,
  'tags:create': tagList,
  'tags:update': tagList,
  'tags:delete': tagList,
  'transcripts:switch': transcript,
  'transcripts:insertAndSwitch': transcript
}

/** Maps, so that no name reaches a method every object inherits (`constructor`). */
const ANNOTATIONS_OF = new Map(Object.entries(ANNOTATION_CHANGES))
const CASES_OF = new Map(Object.entries(CASE_CHANGES))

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
  const annotations = ANNOTATIONS_OF.get(key)
  const cases = CASES_OF.get(key)
  if (annotations === undefined && cases === undefined) return invoke
  return async () => {
    const result = await invoke()
    if (reply.statusCode < 400) {
      const clientId = clientIdOf(request)
      const origin = clientId === undefined ? {} : { origin: clientId }
      // CodeQL accepts a call by a name of the request only behind this kind of check.
      if (typeof annotations === 'function') {
        for (const change of annotations(args as never, result)) {
          events.publishHint(
            WEB_EVENT_VARIANTS_ANNOTATION_CHANGED,
            { ...change, ...origin },
            ANY_ANNOTATION_CHANGED
          )
        }
      }
      if (typeof cases === 'function') {
        const change = cases(args as never, result)
        events.publishHint(WEB_EVENT_CASE_CHANGED, { ...change, ...origin }, ANY_CASE_CHANGED)
      }
    }
    return result
  }
}
