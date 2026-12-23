import type { ExpectedDifference, IpcScenario } from './shared'

interface AuditRow {
  action_type: string
  entity_type: string
  entity_key: string
  old_value: string | null
  new_value: string | null
  user_name: string | null
}

const WEB_ONLY = new Set(['api_call', 'user_account'])

function rowKey(row: AuditRow): string {
  return [row.action_type, row.entity_type, row.entity_key, row.new_value].join(' ')
}

function apiCall(action: 'api_read' | 'api_write', method: string, target: object = {}): string {
  const newValue = JSON.stringify({ success: true, method, ...target })
  return `${action} api_call ${method} ${newValue}`
}

/** What was changed must match; who did it, and calls and logins, are the web's own. */
function split(result: unknown[]): ReturnType<ExpectedDifference['split']> {
  const { data, total_count } = result[0] as { data: AuditRow[]; total_count: number }
  const calls: Record<string, number> = {}
  for (const row of data) {
    if (WEB_ONLY.has(row.entity_type)) calls[rowKey(row)] = (calls[rowKey(row)] ?? 0) + 1
  }
  const sortKey = (row: AuditRow): string => `${rowKey(row)} ${row.old_value}`
  return {
    shared: {
      isWholeLog: total_count === data.length,
      changes: data
        .filter((row) => !WEB_ONLY.has(row.entity_type))
        .map((row) => ({ ...row, user_name: undefined }))
        .sort((left, right) => sortKey(left).localeCompare(sortKey(right)))
    },
    own: { users: [...new Set(data.map((row) => row.user_name))], calls }
  }
}

export const auditScenario: IpcScenario = {
  area: 'audit',
  run: async (ctx) => [await ctx.call('audit', 'query', [{ limit: 200, offset: 0 }])],
  expectedDifference: {
    reason: 'the web server also records logins and API calls, and names the user of every entry',
    split,
    desktop: { users: [null], calls: {} },
    // Everything the harness has called so far: login, the two imports, and
    // the areas before this one. A new call there needs its line here.
    web: {
      users: ['web-gate-admin'],
      calls: {
        'auth_login_success user_account web-gate-admin {"success":true,"role":"admin"}': 1,
        'auth_password_change user_account web-gate-admin {"success":true}': 1,
        [apiCall('api_write', 'import:upload')]: 2,
        [apiCall('api_write', 'import:start', { case_id: 1 })]: 1,
        [apiCall('api_write', 'import:start', { case_id: 2 })]: 1,
        [apiCall('api_read', 'variants:query')]: 1,
        [apiCall('api_write', 'analysis-groups:create', { object_id: 1 })]: 1,
        [apiCall('api_write', 'analysis-groups:addMember', { case_id: 1, object_id: 1 })]: 1,
        [apiCall('api_read', 'analysis-groups:getForCase')]: 1,
        [apiCall('api_write', 'annotations:upsertGlobal')]: 6,
        [apiCall('api_write', 'annotations:upsertPerCase', { case_id: 1, variant_id: 3 })]: 6,
        [apiCall('api_read', 'annotations:getGlobal')]: 6,
        [apiCall('api_read', 'annotations:getForVariant')]: 6
      }
    }
  }
}
