/**
 * The comments of one case, and creating, editing and deleting them.
 *
 * Reads come from the query cache (`queries/case-comments.ts`) and follow the
 * case passed in; a case id of 0 reads nothing. A write resolves once the
 * list has been refetched.
 */

import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useQuery } from '@pinia/colada'
import type { CaseComment, CommentCategory } from '../../../shared/types/api'
import { unwrapIpcResult } from '../../../shared/types/errors'
import { caseCommentsQuery } from '../queries/case-comments'
import { queryApi } from '../queries/gate'
import { createOnce } from './createOnce'
import { refetchAfterWrite } from '../queries/invalidation'
import { queryKeys } from '../queries/keys'
import { NotSentError } from './annotation-messages'
import { useReadValue, withRow } from './read-values'
import { notDeleted, notSaved, unwrapDeleted, unwrapSaved } from './refused-saves'
import { expectedOf, type SeenComments } from './useCommentDraft'
import {
  mdiCalendarCheck,
  mdiFamilyTree,
  mdiFlask,
  mdiLightbulbOutline,
  mdiPill,
  mdiStethoscope
} from '@mdi/js'

export const COMMENT_CATEGORIES: CommentCategory[] = [
  'Clinical Note',
  'Lab Result',
  'Interpretation',
  'Follow-up',
  'Family History',
  'Treatment'
]

export const COMMENT_CATEGORY_ICONS: Record<CommentCategory, string> = {
  'Clinical Note': mdiStethoscope,
  'Lab Result': mdiFlask,
  Interpretation: mdiLightbulbOutline,
  'Follow-up': mdiCalendarCheck,
  'Family History': mdiFamilyTree,
  Treatment: mdiPill
}

export const COMMENT_CATEGORY_COLORS: Record<CommentCategory, string> = {
  'Clinical Note': 'primary',
  'Lab Result': 'info',
  Interpretation: 'warning',
  'Follow-up': 'success',
  'Family History': 'purple',
  Treatment: 'teal'
}

export function useCaseComments(caseId: MaybeRefOrGetter<number>) {
  const { data, isPending, refetch } = useQuery(() => caseCommentsQuery(toValue(caseId)))
  const comments = computed<CaseComment[]>(() => data.value ?? [])

  const shown = useReadValue(
    () => data.value,
    () => toValue(caseId)
  )

  /** By case: the same text in another one is another comment. */
  const creators = new Map<number, ReturnType<typeof createOnce<CaseComment>>>()
  function creatorOf(id: number): ReturnType<typeof createOnce<CaseComment>> {
    const creator =
      creators.get(id) ??
      createOnce(async () => unwrapIpcResult(await queryApi().caseComments.list(id)))
    creators.set(id, creator)
    return creator
  }

  /** Run a write for the current case, then refetch that case's comments. */
  async function write<T>(run: () => Promise<T>): Promise<T> {
    const key = queryKeys.caseComments(toValue(caseId))
    const result = await run()
    await refetchAfterWrite(key)
    return result
  }

  function createComment(category: CommentCategory, content: string): Promise<CaseComment> {
    const id = toValue(caseId)
    return write(async () => {
      const { record } = await creatorOf(id)(
        (comment) => comment.category === category && comment.content === content,
        async () => unwrapIpcResult(await queryApi().caseComments.create(id, category, content))
      )
      if (toValue(caseId) === id) shown.own((list) => [...list, record])
      return record
    })
  }

  /** Refused when a text is stored that is none of `seen`, or the comment is gone. */
  function updateComment(
    commentId: number,
    content: string,
    seen: SeenComments
  ): Promise<CaseComment> {
    const expected = { content: expectedOf(seen) }
    return write(async () => {
      const saved = await unwrapSaved(
        await queryApi().caseComments.update(commentId, content, expected),
        notSaved('comment'),
        () => refetch()
      )
      shown.own(withRow(commentId, { content: saved.content }))
      return saved
    })
  }

  /** Refused when another text is stored than the one shown. */
  async function deleteComment({ id }: Pick<CaseComment, 'id'>): Promise<void> {
    const comment = shown.read()?.find((known) => known.id === id)
    if (comment === undefined) throw new NotSentError(notDeleted('comment')) // it has just come
    await write(async () =>
      unwrapDeleted(
        await queryApi().caseComments.delete(id, { content: [comment.content] }),
        'comment',
        () => refetch()
      )
    )
  }

  return { comments, isLoading: isPending, createComment, updateComment, deleteComment }
}
