import type { CaseComment, CommentCategory } from '../../types/database'
import type { IpcResult } from '../../types/errors'
import type { ExpectedValues } from '../../types/expected-values'

export interface CaseCommentsDomainContract {
  list: (caseId: number) => Promise<IpcResult<CaseComment[]>>
  create: (
    caseId: number,
    category: CommentCategory,
    content: string
  ) => Promise<IpcResult<CaseComment>>
  update: (
    commentId: number,
    content: string,
    expected?: ExpectedValues
  ) => Promise<IpcResult<CaseComment>>
  delete: (commentId: number, expected?: ExpectedValues) => Promise<IpcResult<void>>
}
