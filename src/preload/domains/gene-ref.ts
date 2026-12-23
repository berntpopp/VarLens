import { ipcRenderer } from 'electron'
import type { GeneRefDomainContract } from '../../shared/ipc/domains/gene-ref'

export function createGeneRefApi(): GeneRefDomainContract {
  return {
    info: () => ipcRenderer.invoke('gene-ref:info'),
    assemblies: () => ipcRenderer.invoke('gene-ref:assemblies'),
    update: () => ipcRenderer.invoke('gene-ref:update')
  }
}
