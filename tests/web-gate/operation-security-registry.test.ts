/**
 * Audit / authorization registry completeness (PR-W8, spec §4.1 L3).
 *
 * The web server has ONE security map (src/web/server/security/
 * operation-security-map.ts). This test makes it impossible to:
 *   - serve a method that has no policy (it would be refused at runtime, but
 *     we want the omission caught before it ships),
 *   - keep a stale policy for a method that no longer exists,
 *   - classify a mutating method as a read (so it would skip write auditing),
 *   - leave a write un-audited without a written reason,
 *   - quietly widen what viewers can write or what non-admins can administer.
 */
import { describe, expect, test } from 'vitest'

import { buildDispatcher, publicOverrideKeys } from '../../src/web/server/dispatcher'
import {
  DISPATCHER_SECURITY_MAP,
  HTTP_ROUTE_SECURITY_MAP
} from '../../src/web/server/security/operation-security-map'
import { AUDIT_TARGETS, auditTargets } from '../../src/web/server/security/audit-targets'
import { READ_TASK_TYPES, WRITE_TASK_TYPES } from '../../src/web/server/task-types'
import { isPublicApiPath } from '../../src/web/server/auth'
import { makeDeps } from './helpers/dispatcher-adapters'

const { deps } = makeDeps()
const overrides = buildDispatcher(deps).overrides
const REACHABLE = new Set<string>([
  ...Object.keys(overrides),
  ...READ_TASK_TYPES,
  ...WRITE_TASK_TYPES
])
const ENTRIES = Object.entries(DISPATCHER_SECURITY_MAP)

/** Method-name prefixes that always mean "changes server-side state". */
const MUTATING_VERB =
  /^(create|update|delete|upsert|set|assign|remove|add|start|cancel|switch|insert|reorder|duplicate|activate|deactivate|reactivate|clear|rebuild|run|extract|cleanup|import|reset|change|login|logout)/

function methodOf(key: string): string {
  return key.slice(key.indexOf(':') + 1)
}

describe('operation security registry', () => {
  test('every reachable dispatcher method has exactly one policy', () => {
    const missing = [...REACHABLE].filter((key) => DISPATCHER_SECURITY_MAP[key] === undefined)
    expect(missing, 'add these methods to DISPATCHER_SECURITY_MAP').toEqual([])
  })

  test('the map has no stale entries for methods the dispatcher no longer serves', () => {
    const stale = Object.keys(DISPATCHER_SECURITY_MAP).filter((key) => !REACHABLE.has(key))
    expect(stale, 'remove these entries or restore the handler').toEqual([])
  })

  test('every executor write task and every mutating verb is classified as a write', () => {
    const misclassified = ENTRIES.filter(
      ([key, policy]) =>
        policy.kind !== 'write' &&
        ((WRITE_TASK_TYPES as readonly string[]).includes(key) || MUTATING_VERB.test(methodOf(key)))
    ).map(([key]) => key)
    expect(misclassified).toEqual([])
  })

  test('executor read tasks are never classified as writes', () => {
    const wrong = READ_TASK_TYPES.filter((key) => DISPATCHER_SECURITY_MAP[key]?.kind === 'write')
    expect(wrong).toEqual([])
  })

  test('every write is audited (by the wrapper or its handler) or exempt with a reason', () => {
    const all = { ...DISPATCHER_SECURITY_MAP, ...HTTP_ROUTE_SECURITY_MAP }
    for (const [key, policy] of Object.entries(all)) {
      const audit = policy.audit
      if (audit.mode === 'handler') {
        expect(
          audit.event.trim().length,
          `${key}: handler audit must name its event`
        ).toBeGreaterThan(3)
      }
      if (audit.mode === 'exempt') {
        expect(audit.reason, `${key}: exemption reason must be a sentence`).toMatch(
          /^[A-Z].{19,}\.$/
        )
      }
    }
  })

  test('handler-audited methods are exactly the ones that write their own audit rows', () => {
    const handlerAudited = ENTRIES.filter(([, p]) => p.audit.mode === 'handler')
      .map(([key]) => key)
      .sort()
    expect(handlerAudited).toEqual([
      'auth:changePassword',
      'auth:createUser',
      'auth:deactivateUser',
      'auth:login',
      'auth:logout',
      'auth:reactivateUser',
      'auth:resetPassword',
      'auth:setRole',
      // The transaction that hides a case writes its row.
      'cases:delete',
      'cases:deleteAll',
      'cases:deleteBatch',
      'cases:startDelete',
      // Outbound reference lookups write their own egress audit row (P-C).
      'gnomad:getClinVarVariants',
      'gnomad:getVariants',
      'myvariant:fetch',
      'panels:searchPanelApp',
      'reference-services:setPolicy',
      'spliceai:fetch'
    ])
  })

  test('every write the wrapper audits says what it acted on, or why it does not', () => {
    const audited = ENTRIES.filter(([, p]) => p.kind === 'write' && p.audit.mode === 'wrapper')
    expect(
      audited.map(([key]) => key).filter((key) => AUDIT_TARGETS[key] === undefined),
      'add these methods to AUDIT_TARGETS'
    ).toEqual([])
    for (const [key, target] of Object.entries(AUDIT_TARGETS)) {
      expect(DISPATCHER_SECURITY_MAP[key]?.audit.mode, key).toBe('wrapper')
      if (typeof target === 'string') expect(target, key).toMatch(/^[A-Z].{19,}\.$/)
    }
  })

  test.each<[string, unknown[], unknown, object[]]>([
    ['case-metadata:upsert', [7, { notes: 'x' }], undefined, [{ case_id: 7 }]],
    ['case-metadata:assignCohort', [7, 3], undefined, [{ case_id: 7, object_id: 3 }]],
    ['case-metadata:createCohort', ['Trio', null], { id: 3 }, [{ object_id: 3 }]],
    ['case-comments:create', [7, 'note', 'x'], { id: 4 }, [{ case_id: 7, object_id: 4 }]],
    ['case-comments:update', [4, 'x'], { id: 4, case_id: 7 }, [{ case_id: 7, object_id: 4 }]],
    ['case-comments:delete', [4], { case_id: 7 }, [{ case_id: 7, object_id: 4 }]],
    ['case-metrics:delete', [7, 3], undefined, [{ case_id: 7, object_id: 3 }]],
    ['tags:removeVariantTag', [7, 9, 2], 1, [{ case_id: 7, variant_id: 9, object_id: 2 }]],
    ['tags:assignVariantTag', [7, 9, 2], 1, [{ case_id: 7, variant_id: 9, object_id: 2 }]],
    ['analysis-groups:removeMember', [5, 7], undefined, [{ case_id: 7, object_id: 5 }]],
    ['import:start', ['ref', 'Jane'], { caseId: 7 }, [{ case_id: 7 }]],
    // Cancelled, or every file failed: nothing was stored, so there is no row.
    ['import:start', ['ref', 'Jane'], { caseId: 0 }, []],
    ['import:startMultiFile', ['Jane', []], { caseId: 0, files: [] }, []],
    ['batch-import:start', [['ref'], 'skip'], { accepted: true, jobId: 'j' }, []],
    ['cases:resolveBuildReviews', [[]], undefined, [{}]],
    [
      'cases:resolveBuildReviews',
      [
        [
          { caseId: 1, build: 'GRCh37' },
          { caseId: 2, build: 'GRCh38' }
        ]
      ],
      undefined,
      [{ case_id: 1 }, { case_id: 2 }]
    ],
    ['presets:reorder', [[1, 2]], undefined, [{}]]
  ])('%s names its target by id', (key, args, result, expected) => {
    expect(auditTargets(key, args, result)).toEqual(expected)
  })

  test.each(['constructor', 'toString', '__proto__'])(
    'no inherited method is a target: %s',
    (key) => {
      expect(auditTargets(key, [1], { id: 2 })).toEqual([{}])
    }
  )

  test('viewers can only perform self-service writes', () => {
    const viewerWrites = ENTRIES.filter(
      ([, p]) => p.kind === 'write' && (p.minRole === 'viewer' || p.minRole === 'public')
    )
      .map(([key]) => key)
      .sort()
    expect(viewerWrites).toEqual(['auth:changePassword', 'auth:login', 'auth:logout', 'vep:cancel'])
  })

  test('administration stays admin-only', () => {
    const adminOnly = ENTRIES.filter(([, p]) => p.minRole === 'admin')
      .map(([key]) => key)
      .sort()
    expect(adminOnly).toEqual([
      'audit:query',
      'auth:createUser',
      'auth:deactivateUser',
      'auth:listUsers',
      'auth:reactivateUser',
      'auth:resetPassword',
      'auth:setRole',
      'cases:deleteAll',
      'hpo:clearCache',
      'myvariant:clearCache',
      'reference-services:setPolicy',
      'spliceai:clearCache',
      'vep:clearCache'
    ])
  })

  test('public policies match the public overrides and the session gate allowlist', () => {
    const publicPolicies = ENTRIES.filter(([, p]) => p.minRole === 'public')
      .map(([key]) => key)
      .sort()
    expect(publicPolicies).toEqual([...publicOverrideKeys(overrides)].sort())
    for (const key of publicPolicies) {
      const [domain, method] = key.split(':')
      expect(isPublicApiPath(`/api/${domain}/${method}`), key).toBe(true)
    }
  })

  test('non-dispatcher routes declare their policies', () => {
    expect(Object.keys(HTTP_ROUTE_SECURITY_MAP).sort()).toEqual([
      'http:events',
      'http:export:download',
      'http:import:discardUpload',
      'http:import:upload'
    ])
    expect(HTTP_ROUTE_SECURITY_MAP['http:import:discardUpload'].minRole).toBe('analyst')
    expect(HTTP_ROUTE_SECURITY_MAP['http:import:upload'].minRole).toBe('analyst')
    expect(HTTP_ROUTE_SECURITY_MAP['http:export:download'].minRole).toBe('analyst')
  })
})
