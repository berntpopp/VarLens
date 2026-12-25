/**
 * Draft model for the analysis-group editor: the form state, its PED-derived
 * preview, and the save.
 */
import type { AnalysisGroup, AnalysisGroupMember, WindowAPI } from '../../../../shared/types/api'
import type { ListedAnalysisGroup } from '../../../../shared/ipc/domains/analysis-groups'
import type { AffectedStatusValue, AnalysisGroupRole } from '../../../../shared/types/database'
import type { AnalysisGroupUpdates } from '../../../../shared/types/analysis-group-updates'
import type { ExpectedValues } from '../../../../shared/types/expected-values'
import { unwrapIpcResult } from '../../../../shared/types/errors'
import { createOnce } from '../../composables/createOnce'
import { ownFamily } from '../../composables/useAnalysisGroups'
import { logService } from '../../services/LogService'
import { formatError, isFromOtherDatabase } from '../../utils/ipc-result'
import { derivePedRoles, type PedIndividual } from '../../../../shared/utils/ped-parser'

export interface MemberDraft {
  caseId: number | null
  role: AnalysisGroupRole
  affectedStatus: AffectedStatusValue
  individualId: string | null
}

export interface GroupDraft {
  id: number | null
  name: string
  groupType: 'family' | 'tumor_normal'
  members: MemberDraft[]
}

export interface CaseOption {
  id: number
  name: string
}

export const FAMILY_ROLES: AnalysisGroupRole[] = [
  'proband',
  'mother',
  'father',
  'sibling',
  'partner',
  'other'
]
export const TUMOR_NORMAL_ROLES: AnalysisGroupRole[] = ['tumor', 'normal']
export const AFFECTED_STATUSES: AffectedStatusValue[] = ['affected', 'unaffected', 'unknown']

/** Plain copy (structuredClone rejects Vue reactive proxies). */
export const cloneDraft = (d: GroupDraft): GroupDraft => ({
  ...d,
  members: d.members.map((m) => ({ ...m }))
})

/** Exact case-name match, else a unique case-insensitive match, else null. */
export function matchCase(individualId: string, cases: CaseOption[]): number | null {
  const exact = cases.find((c) => c.name === individualId)
  if (exact) return exact.id
  const lower = individualId.toLowerCase()
  const loose = cases.filter((c) => c.name.toLowerCase() === lower)
  return loose.length === 1 ? loose[0].id : null
}

/** One PED family as an unsaved group; unmatched individuals keep `caseId: null`. */
export function draftFromPed(
  familyId: string,
  family: PedIndividual[],
  cases: CaseOption[]
): GroupDraft {
  const roles = derivePedRoles(family)
  return {
    id: null,
    name: familyId,
    groupType: 'family',
    members: family.map((ind) => ({
      caseId: matchCase(ind.individualId, cases),
      role: roles.get(ind.individualId) ?? 'other',
      affectedStatus: ind.phenotype,
      individualId: ind.individualId
    }))
  }
}

/** Why the draft cannot be saved yet, or null when it can. */
export function draftProblem(draft: GroupDraft): string | null {
  if (draft.name.trim() === '') return 'Enter a group name.'
  if (draft.members.some((m) => m.caseId === null)) {
    return 'Assign a case to every member or remove the unmatched ones.'
  }
  const ids = draft.members.map((m) => m.caseId)
  if (new Set(ids).size !== ids.length) return 'A case can only be a member once.'
  return null
}

/** Form state of a persisted group as returned by `analysisGroups.get`. */
export function draftFromGroup(
  group: AnalysisGroup & { members: AnalysisGroupMember[] }
): GroupDraft {
  return {
    id: group.id,
    name: group.name,
    groupType: group.group_type === 'tumor_normal' ? 'tumor_normal' : 'family',
    members: group.members.map((m) => ({
      caseId: m.case_id,
      role: m.role as AnalysisGroupRole,
      affectedStatus: m.affected_status as AffectedStatusValue,
      individualId: m.individual_id
    }))
  }
}

type StoredMembers = NonNullable<AnalysisGroupUpdates['members']>

/** A draft without problems, by stored field. */
export const groupValues = ({
  name,
  members
}: GroupDraft): { name: string; members: StoredMembers } => ({
  name: name.trim(),
  members: members.map((member) => ({ ...member, caseId: member.caseId as number }))
})

async function deleteQuietly(
  api: WindowAPI,
  groupId: number,
  expected: ExpectedValues
): Promise<void> {
  try {
    unwrapIpcResult(await api.analysisGroups.delete(groupId, expected))
  } catch (err) {
    logService.error(`Could not roll back group ${groupId}: ${formatError(err)}`, 'group-draft')
  }
}

/** One per editor: it remembers a create that was not answered. */
export const groupCreator = (api: WindowAPI): ReturnType<typeof createOnce<ListedAnalysisGroup>> =>
  createOnce(async () => unwrapIpcResult(await api.analysisGroups.list()))

/**
 * Stores a draft; an edited group in one step, and only over the `expected`
 * one. A new group whose members cannot be stored is deleted again.
 */
export async function saveGroupDraft(
  api: WindowAPI,
  draft: GroupDraft,
  expected: ExpectedValues,
  createGroup = groupCreator(api)
): Promise<number> {
  const { name, members } = groupValues(draft)
  if (draft.id !== null) {
    ownFamily(
      unwrapIpcResult(await api.analysisGroups.update(draft.id, { name, members }, expected))
    )
    return draft.id
  }
  const { record } = await createGroup(
    async (group) =>
      group.name === name &&
      group.group_type === draft.groupType &&
      unwrapIpcResult(await api.analysisGroups.get(group.id)).members.length === 0,
    async () =>
      unwrapIpcResult(await api.analysisGroups.create({ name, groupType: draft.groupType }))
  )
  try {
    unwrapIpcResult(await api.analysisGroups.update(record.id, { members }, { members: [[]] }))
  } catch (err) {
    // Without this a retry of Save would create a second, duplicate group.
    if (!isFromOtherDatabase(err)) {
      await deleteQuietly(api, record.id, { members: [[], members] })
    }
    throw err
  }
  return record.id
}
