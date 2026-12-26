import type { GeneRefInfo, AssemblyInfo, GeneRefUpdateResult } from '../../types/api'
import type { IpcResult } from '../../types/errors'

export interface GeneRefDomainContract {
  info: () => Promise<IpcResult<GeneRefInfo>>
  assemblies: () => Promise<IpcResult<AssemblyInfo[]>>
  update: () => Promise<IpcResult<GeneRefUpdateResult>>
}
