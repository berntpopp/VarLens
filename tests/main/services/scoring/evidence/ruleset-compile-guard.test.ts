/**
 * `compileRuleset` validates first and compiles second. The two use the same
 * DSL compiler, so a condition only one of them rejects needs the validator to
 * be wrong — which must still fail loudly instead of scoring with a broken rule.
 */
import { expect, it, vi } from 'vitest'
import { compileRuleset } from '../../../../../src/main/services/scoring/evidence/ruleset'

vi.mock('../../../../../src/shared/evidence/ruleset-problems', async (original) => ({
  ...(await original<object>()),
  rulesetProblems: () => []
}))

it('refuses a condition the validator let through', () => {
  const ruleset = {
    version: 1 as const,
    id: 'x',
    modes: [{ id: 'fallback' as const, label: 'f', when: null, points: 0 }],
    groups: [
      {
        id: 'g',
        label: 'g',
        scope: 'global' as const,
        rules: [{ id: 'bad', label: 'bad', when: 'nope:=:1', points: 1 }]
      }
    ]
  }
  expect(() => compileRuleset(ruleset)).toThrow(/Invalid evidence ruleset: .*nope/)
})
