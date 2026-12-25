import { ipcRenderer } from 'electron'
import { subscribeToIpcEvent } from '../window-api/events'
import type { CaseMetadataDomainContract } from '../../shared/ipc/domains/case-metadata'

export function createCaseMetadataApi(): CaseMetadataDomainContract {
  return {
    get: (caseId) => ipcRenderer.invoke('case-metadata:get', caseId),
    upsert: (caseId, updates, expected) =>
      ipcRenderer.invoke('case-metadata:upsert', caseId, updates, expected),
    listCohorts: () => ipcRenderer.invoke('case-metadata:listCohorts'),
    createCohort: (name, description) =>
      ipcRenderer.invoke('case-metadata:createCohort', name, description),
    updateCohort: (cohortId, updates, expected) =>
      ipcRenderer.invoke('case-metadata:updateCohort', cohortId, updates, expected),
    deleteCohort: (cohortId, expected) =>
      ipcRenderer.invoke('case-metadata:deleteCohort', cohortId, expected),
    assignCohort: (caseId, cohortId) =>
      ipcRenderer.invoke('case-metadata:assignCohort', caseId, cohortId),
    removeCohort: (caseId, cohortId) =>
      ipcRenderer.invoke('case-metadata:removeCohort', caseId, cohortId),
    setCohorts: (caseId, cohortIds, expected) =>
      ipcRenderer.invoke('case-metadata:setCohorts', caseId, cohortIds, expected),
    assignHpoTerm: (caseId, hpoId, hpoLabel, flags, expected) =>
      ipcRenderer.invoke('case-metadata:assignHpoTerm', caseId, hpoId, hpoLabel, flags, expected),
    removeHpoTerm: (caseId, hpoId, expected) =>
      ipcRenderer.invoke('case-metadata:removeHpoTerm', caseId, hpoId, expected),
    getDataInfo: (caseId) => ipcRenderer.invoke('case-metadata:getDataInfo', caseId),
    upsertDataInfo: (caseId, updates, expected) =>
      ipcRenderer.invoke('case-metadata:upsertDataInfo', caseId, updates, expected),
    listExternalIds: (caseId) => ipcRenderer.invoke('case-metadata:listExternalIds', caseId),
    upsertExternalId: (caseId, idType, idValue, expected) =>
      ipcRenderer.invoke('case-metadata:upsertExternalId', caseId, idType, idValue, expected),
    deleteExternalId: (caseId, idType, expected) =>
      ipcRenderer.invoke('case-metadata:deleteExternalId', caseId, idType, expected),
    distinctHpoTerms: () => ipcRenderer.invoke('case-metadata:distinctHpoTerms'),
    distinctPlatforms: () => ipcRenderer.invoke('case-metadata:distinctPlatforms'),
    distinctExternalIdTypes: () => ipcRenderer.invoke('case-metadata:distinctExternalIdTypes'),
    getFullMetadata: (caseId) => ipcRenderer.invoke('case-metadata:getFullMetadata', caseId),
    // Sent by the web server only: on the desktop, one window changes what it shows.
    onChanged: (callback) => subscribeToIpcEvent('case-metadata:changed', callback)
  }
}
