import { describe, expect, it } from 'vitest'

import { compareCounts, countErrors, stoppedAtSyntax } from '../../scripts/typecheck-tests.mjs'

describe('test typecheck ratchet', () => {
  it('counts located errors per test file and leaves sources to their own project', () => {
    const output = [
      "tests/main/b.test.ts(3,5): error TS2345: Argument of type 'X' is not assignable.",
      "  Type 'X' is missing the following properties",
      'tests/main/b.test.ts(9,1): error TS2532: Object is possibly undefined.',
      'tests/main/a.test.ts(1,1): error TS2305: Module has no exported member.',
      'src/main/index.ts(1,1): error TS2304: Cannot find name.'
    ].join('\n')

    expect(countErrors(output)).toEqual({ 'tests/main/a.test.ts': 1, 'tests/main/b.test.ts': 2 })
  })

  it('reports growth, new files and slack', () => {
    const { grown, shrunk } = compareCounts(
      { same: 1, more: 2, added: 1 },
      { same: 1, more: 1, fixed: 3 }
    )

    expect(grown.map(({ file }) => file)).toEqual(['added', 'more'])
    expect(shrunk).toEqual([{ file: 'fixed', now: 0, known: 3 }])
  })

  it('tells a run that stopped at a syntax error from one that checked types', () => {
    const syntax = 'src/a.ts(2,1): error TS1185: Merge conflict marker encountered.'
    expect(stoppedAtSyntax(syntax)).toBe(true)
    expect(stoppedAtSyntax(`${syntax}\ntests/b.test.ts(1,1): error TS2305: No export.`)).toBe(false)
    expect(stoppedAtSyntax('')).toBe(false)
  })
})
