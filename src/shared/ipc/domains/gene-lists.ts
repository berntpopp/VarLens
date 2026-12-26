import type { GeneList, GeneListWithCount } from '../../types/database'
import type { IpcResult } from '../../types/errors'
import type { ExpectedValues } from '../../types/expected-values'

export interface GeneListsDomainContract {
  list: () => Promise<IpcResult<GeneListWithCount[]>>
  create: (name: string, description?: string | null) => Promise<IpcResult<GeneList>>
  delete: (id: number, expected?: ExpectedValues) => Promise<IpcResult<void>>
  getGenes: (listId: number) => Promise<IpcResult<string[]>>
  setGenes: (
    listId: number,
    genes: string[],
    expected?: ExpectedValues
  ) => Promise<IpcResult<string[]>>
}
