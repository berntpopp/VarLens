import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg'

import type {
  AffectedStatusValue,
  AnalysisGroup,
  AnalysisGroupMember,
  AnalysisGroupRole,
  AnalysisGroupWithMembers
} from '../../database/types'
import type { AnalysisGroupUpdates } from '../../../shared/types/analysis-group-updates'
import type { ListedAnalysisGroup } from '../../../shared/ipc/domains/analysis-groups'
import {
  unfinishedMembersSql,
  withUnfinishedMembers,
  type UnfinishedMemberRow
} from '../../../shared/sql/inheritance-sql'
import { quoteIdentifier } from './identifiers'
import { nameBeforeDeletion } from './PostgresCaseLifecycleRepository'
import { laterStampSql } from './row-values'
import { withTransaction } from './transaction'

interface AnalysisGroupRow extends QueryResultRow {
  id: unknown
  name: unknown
  group_type: unknown
  description: unknown
  created_at: unknown
  updated_at: unknown
}

interface AnalysisGroupMemberRow extends QueryResultRow {
  id: unknown
  group_id: unknown
  case_id: unknown
  role: unknown
  affected_status: unknown
  individual_id: unknown
}

interface GroupIdRow extends QueryResultRow {
  group_id: unknown
}

function rowToGroup(row: AnalysisGroupRow): AnalysisGroup {
  return {
    id: Number(row.id),
    name: String(row.name),
    group_type: row.group_type as AnalysisGroup['group_type'],
    description:
      row.description === null || row.description === undefined ? null : String(row.description),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at)
  }
}

function rowToMember(row: AnalysisGroupMemberRow): AnalysisGroupMember {
  return {
    id: Number(row.id),
    group_id: Number(row.group_id),
    case_id: Number(row.case_id),
    role: row.role as AnalysisGroupRole,
    affected_status: row.affected_status as AffectedStatusValue,
    individual_id:
      row.individual_id === null || row.individual_id === undefined
        ? null
        : String(row.individual_id)
  }
}

export class PostgresAnalysisGroupsRepository {
  private readonly schemaName: string

  constructor(
    private readonly pool: Pick<Pool, 'query' | 'connect'>,
    schema: string
  ) {
    this.schemaName = quoteIdentifier(schema)
  }

  async listGroups(): Promise<ListedAnalysisGroup[]> {
    const result = await this.pool.query<AnalysisGroupRow>(
      `SELECT * FROM ${this.groupsTable()} ORDER BY created_at DESC`
    )
    // The view `cases` leaves out the cases asked for here.
    const unfinished = await this.pool.query<UnfinishedMemberRow>(
      unfinishedMembersSql(this.membersTable(), `${this.schemaName}."cases_all"`)
    )

    return withUnfinishedMembers(
      result.rows.map(rowToGroup),
      unfinished.rows.map((row) => ({ ...row, case_name: nameBeforeDeletion(row.case_name) }))
    )
  }

  async createGroup(
    name: string,
    groupType: 'family' | 'tumor_normal' = 'family',
    description?: string
  ): Promise<AnalysisGroup> {
    const now = Date.now()
    const result = await this.pool.query<AnalysisGroupRow>(
      `
        INSERT INTO ${this.groupsTable()} (name, group_type, description, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING *
      `,
      [name, groupType, description ?? null, now, now]
    )

    return rowToGroup(firstRow(result, 'Analysis group insert returned no rows'))
  }

  async getGroup(id: number): Promise<AnalysisGroup> {
    const result = await this.pool.query<AnalysisGroupRow>(
      `SELECT * FROM ${this.groupsTable()} WHERE id = $1`,
      [id]
    )
    const row = result.rows[0]
    if (row === undefined) throw new Error(`Analysis group ${id} not found`)
    return rowToGroup(row)
  }

  async getGroupWithMembers(id: number): Promise<AnalysisGroupWithMembers> {
    const group = await this.getGroup(id)
    const members = await this.getMembers(id)
    return { ...group, members }
  }

  async getGroupForCase(caseId: number): Promise<AnalysisGroup | null> {
    const result = await this.pool.query<GroupIdRow>(
      `SELECT group_id FROM ${this.membersTable()} WHERE case_id = $1 ORDER BY group_id LIMIT 1`,
      [caseId]
    )
    const row = result.rows[0]
    if (row === undefined) return null
    return await this.getGroup(Number(row.group_id))
  }

  async updateGroup(id: number, updates: AnalysisGroupUpdates): Promise<AnalysisGroup> {
    const { members } = updates
    if (members === undefined) return await this.updateGroupRow(this.pool, id, updates)
    return await withTransaction(this.pool, async (client) => {
      // Locks the group, so two saves cannot mix their members.
      const group = await this.updateGroupRow(client, id, updates)
      await client.query(`DELETE FROM ${this.membersTable()} WHERE group_id = $1`, [id])
      for (const { caseId, role, affectedStatus, individualId } of members) {
        await this.insertMember(client, id, caseId, role, affectedStatus, individualId)
      }
      return group
    })
  }

  /** One statement: a field that is not given keeps what is stored by then. */
  private async updateGroupRow(
    target: Pick<Pool | PoolClient, 'query'>,
    id: number,
    { name, description }: AnalysisGroupUpdates
  ): Promise<AnalysisGroup> {
    const result = await target.query<AnalysisGroupRow>(
      `
        UPDATE ${this.groupsTable()}
        SET name = COALESCE($1, name),
            description = CASE WHEN $2 THEN $3 ELSE description END,
            updated_at = ${laterStampSql('$4')}
        WHERE id = $5
        RETURNING *
      `,
      [name ?? null, description !== undefined, description ?? null, Date.now(), id]
    )

    return rowToGroup(firstRow(result, `Analysis group ${id} not found`))
  }

  /** First in a change of its members, which is a change of the group: locks it as well. */
  private async touchGroup(client: Pick<PoolClient, 'query'>, id: number): Promise<void> {
    await client.query(
      `UPDATE ${this.groupsTable()} SET updated_at = ${laterStampSql('$1')} WHERE id = $2`,
      [Date.now(), id]
    )
  }

  async deleteGroup(id: number): Promise<void> {
    await this.pool.query(`DELETE FROM ${this.groupsTable()} WHERE id = $1`, [id])
  }

  async addMember(
    groupId: number,
    caseId: number,
    role: AnalysisGroupRole,
    affectedStatus: AffectedStatusValue = 'unknown',
    individualId?: string
  ): Promise<AnalysisGroupMember> {
    return await withTransaction(this.pool, async (client) => {
      await this.touchGroup(client, groupId)
      return await this.insertMember(client, groupId, caseId, role, affectedStatus, individualId)
    })
  }

  private async insertMember(
    client: Pick<PoolClient, 'query'>,
    groupId: number,
    caseId: number,
    role: AnalysisGroupRole,
    affectedStatus: AffectedStatusValue,
    individualId?: string | null
  ): Promise<AnalysisGroupMember> {
    const result = await client.query<AnalysisGroupMemberRow>(
      `
        INSERT INTO ${this.membersTable()}
          (group_id, case_id, role, affected_status, individual_id)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING *
      `,
      [groupId, caseId, role, affectedStatus, individualId ?? null]
    )

    return rowToMember(firstRow(result, 'Analysis group member insert returned no rows'))
  }

  async removeMember(groupId: number, caseId: number): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await this.touchGroup(client, groupId)
      await client.query(
        `DELETE FROM ${this.membersTable()} WHERE group_id = $1 AND case_id = $2`,
        [groupId, caseId]
      )
    })
  }

  async getMembers(groupId: number): Promise<AnalysisGroupMember[]> {
    const result = await this.pool.query<AnalysisGroupMemberRow>(
      `SELECT * FROM ${this.membersTable()} WHERE group_id = $1 ORDER BY role`,
      [groupId]
    )

    return result.rows.map(rowToMember)
  }

  private groupsTable(): string {
    return `${this.schemaName}."analysis_groups"`
  }

  private membersTable(): string {
    return `${this.schemaName}."analysis_group_members"`
  }
}

function firstRow<T extends QueryResultRow>(result: QueryResult<T>, message: string): T {
  const row = result.rows[0]
  if (row === undefined) throw new Error(message)
  return row
}
