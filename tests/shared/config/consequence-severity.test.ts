/** One reading of a stored `func` value: the rules, the offered filter values and the SQL filter. */
import Database from 'better-sqlite3-multiple-ciphers'
import { expect, it } from 'vitest'
import { splitFuncTerms } from '../../../src/shared/config/consequence-severity.config'
import { funcTermFilterSql } from '../../../src/shared/filters/func-term-filter'
import { consequenceTerms } from '../../../src/renderer/src/utils/association-filters'
import { offeredConsequenceTerms } from '../../../src/renderer/src/utils/filters/offeredValues'

const STORED = [
  'stop_gained',
  'stop_gained&splice_region_variant',
  'missense_variant, splice_region_variant',
  'intron_variant, NMD_transcript_variant&splice_region_variant'
]
const TERMS = [
  'NMD_transcript_variant',
  'intron_variant',
  'missense_variant',
  'splice_region_variant',
  'stop_gained'
]

it('offers each term once, whichever way older and newer versions joined them', () => {
  expect(consequenceTerms(STORED)).toEqual(TERMS)
  const meta = { key: 'func', distinctCount: STORED.length, distinctValues: STORED }
  expect(offeredConsequenceTerms([meta as never]).sort()).toEqual(TERMS)
})

it.each(TERMS)('the filter on the offered %s finds every value that holds it', (term) => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE v (func TEXT)')
  for (const func of STORED) db.prepare('INSERT INTO v VALUES (?)').run(func)
  const bound: string[] = []
  const bind = (value: string): string => (bound.push(value), '?')
  const where = funcTermFilterSql([term], { column: 'func', dialect: 'sqlite', bind })
  const found = db
    .prepare(`SELECT func FROM v WHERE ${where}`)
    .pluck()
    .all(...bound)
  expect(found).toEqual(STORED.filter((func) => splitFuncTerms(func).includes(term)))
  expect(found.length).toBeGreaterThan(0)
  db.close()
})
