import { BaseRepository } from './BaseRepository'
import type {
  AnalysisGroup,
  AnalysisGroupMember,
  AnalysisGroupWithMembers,
  AnalysisGroupRole,
  AffectedStatusValue
} from './types'
import type { AnalysisGroupUpdates } from '../../shared/types/analysis-group-updates'
import type { ListedAnalysisGroup } from '../../shared/ipc/domains/analysis-groups'
import {
  unfinishedMembersSql,
  withUnfinishedMembers,
  type UnfinishedMemberRow
} from '../../shared/sql/inheritance-sql'

export class AnalysisGroupRepository extends BaseRepository {
  listGroups(): ListedAnalysisGroup[] {
    const groups = this.db
      .prepare('SELECT * FROM analysis_groups ORDER BY created_at DESC')
      .all() as AnalysisGroup[]
    const unfinished = this.db
      .prepare(unfinishedMembersSql('analysis_group_members', 'cases'))
      .all() as UnfinishedMemberRow[]
    return withUnfinishedMembers(groups, unfinished)
  }

  createGroup(
    name: string,
    groupType: 'family' | 'tumor_normal' = 'family',
    description?: string
  ): AnalysisGroup {
    const now = Date.now()
    const result = this.db
      .prepare(
        'INSERT INTO analysis_groups (name, group_type, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(name, groupType, description ?? null, now, now)
    return this.getGroup(result.lastInsertRowid as number)
  }

  getGroup(id: number): AnalysisGroup {
    const row = this.db.prepare('SELECT * FROM analysis_groups WHERE id = ?').get(id) as
      AnalysisGroup | undefined
    if (!row) throw new Error(`Analysis group ${id} not found`)
    return row
  }

  getGroupWithMembers(id: number): AnalysisGroupWithMembers {
    const group = this.getGroup(id)
    const members = this.getMembers(id)
    return { ...group, members }
  }

  getGroupForCase(caseId: number): AnalysisGroup | null {
    const member = this.db
      .prepare(
        'SELECT group_id FROM analysis_group_members WHERE case_id = ? ORDER BY group_id LIMIT 1'
      )
      .get(caseId) as { group_id: number } | undefined
    if (!member) return null
    return this.getGroup(member.group_id)
  }

  updateGroup(id: number, updates: AnalysisGroupUpdates): AnalysisGroup {
    this.getGroup(id) // says that there is no such group
    return this.runTransaction(() => {
      const group = this.getGroup(id)
      const description =
        updates.description === undefined ? group.description : updates.description
      this.db
        .prepare('UPDATE analysis_groups SET name = ?, description = ? WHERE id = ?')
        .run(updates.name ?? group.name, description, id)
      this.touchGroup(id)
      if (updates.members !== undefined) {
        this.db.prepare('DELETE FROM analysis_group_members WHERE group_id = ?').run(id)
        for (const { caseId, role, affectedStatus, individualId } of updates.members) {
          this.insertMember(id, caseId, role, affectedStatus, individualId ?? undefined)
        }
      }
      return this.getGroup(id)
    })
  }

  /** A change of the members is a change of the group. */
  private touchGroup(id: number): void {
    this.db
      .prepare('UPDATE analysis_groups SET updated_at = max(?, updated_at + 1) WHERE id = ?')
      .run(Date.now(), id)
  }

  deleteGroup(id: number): void {
    this.db.prepare('DELETE FROM analysis_groups WHERE id = ?').run(id)
  }

  addMember(
    groupId: number,
    caseId: number,
    role: AnalysisGroupRole,
    affectedStatus: AffectedStatusValue = 'unknown',
    individualId?: string
  ): AnalysisGroupMember {
    return this.runTransaction(() => {
      this.touchGroup(groupId)
      return this.insertMember(groupId, caseId, role, affectedStatus, individualId)
    })
  }

  private insertMember(
    groupId: number,
    caseId: number,
    role: AnalysisGroupRole,
    affectedStatus: AffectedStatusValue,
    individualId?: string
  ): AnalysisGroupMember {
    const result = this.db
      .prepare(
        'INSERT INTO analysis_group_members (group_id, case_id, role, affected_status, individual_id) VALUES (?, ?, ?, ?, ?)'
      )
      .run(groupId, caseId, role, affectedStatus, individualId ?? null)
    return this.db
      .prepare('SELECT * FROM analysis_group_members WHERE id = ?')
      .get(result.lastInsertRowid as number) as AnalysisGroupMember
  }

  removeMember(groupId: number, caseId: number): void {
    this.runTransaction(() => {
      this.touchGroup(groupId)
      this.db
        .prepare('DELETE FROM analysis_group_members WHERE group_id = ? AND case_id = ?')
        .run(groupId, caseId)
    })
  }

  getMembers(groupId: number): AnalysisGroupMember[] {
    return this.db
      .prepare('SELECT * FROM analysis_group_members WHERE group_id = ? ORDER BY role')
      .all(groupId) as AnalysisGroupMember[]
  }
}
