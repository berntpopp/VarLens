import type { FastifyReply, FastifyRequest } from 'fastify'

import { OTHER_USER, PAGE_USER_HEADER, PAGE_USER_QUERY } from '../../../shared/types/page-user'

/**
 * Tells who is signed in, and answers 409 when the request names another user as the
 * one its page was loaded for. True when answered. Requests that name nobody pass.
 */
export function refusesOtherUser(
  request: FastifyRequest,
  reply: FastifyReply,
  userId: number
): boolean {
  reply.header(PAGE_USER_HEADER, String(userId))
  const loadedFor =
    request.headers[PAGE_USER_HEADER] ??
    (request.query as Record<string, unknown> | undefined)?.[PAGE_USER_QUERY]
  if (loadedFor === undefined || loadedFor === String(userId)) return false
  reply.code(409).send({
    code: OTHER_USER,
    message: 'another user is signed in',
    userMessage: 'Another user has signed in. Nothing was saved from this page.'
  })
  return true
}
