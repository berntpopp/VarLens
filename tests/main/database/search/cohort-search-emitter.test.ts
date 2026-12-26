import Database from 'better-sqlite3-multiple-ciphers'
import { describe, it, expect } from 'vitest'
import { emitCohortSearch } from '../../../../src/main/database/search/cohort-search-emitter'
import { tokenize, parse } from '../../../../src/shared/utils/boolean-search'

/** One pattern per searched column: gene, impact, OMIM number, consequence terms, transcript. */
const perColumn = (pattern: string): string[] => Array.from({ length: 5 }, () => pattern)

function emit(input: string) {
  return emitCohortSearch(parse(tokenize(input)))
}

describe('emitCohortSearch', () => {
  it('emits LIKE conditions for single term', () => {
    const { sql, params } = emit('BRCA1')
    expect(sql).toContain('LIKE ?')
    expect(params).toEqual(perColumn('%BRCA1%'))
  })

  it('emits AND between two terms', () => {
    const { sql, params } = emit('BRCA1 AND TP53')
    expect(sql).toContain('AND')
    expect(params).toEqual([...perColumn('%BRCA1%'), ...perColumn('%TP53%')])
  })

  it('emits OR between two terms', () => {
    const { sql, params } = emit('BRCA1 OR TP53')
    expect(sql).toContain('OR')
    expect(params).toEqual([...perColumn('%BRCA1%'), ...perColumn('%TP53%')])
  })

  it('emits NOT correctly for A OR NOT B', () => {
    const { sql, params } = emit('BRCA1 OR NOT TP53')
    expect(sql).toContain('OR')
    expect(sql).toContain('NOT')
    expect(params).toEqual([...perColumn('%BRCA1%'), ...perColumn('%TP53%')])
    // The bug: old code emitted "OR AND NOT" — verify it's gone
    expect(sql).not.toMatch(/OR\s+AND\s+NOT/)
  })

  it('handles genomic coordinate pattern', () => {
    const { sql, params } = emit('chr1:12345')
    // Each build stores its own spelling, so both must match (#492).
    expect(sql).toBe('(cvs.chr IN (?, ?) AND cvs.pos = ?)')
    expect(params).toEqual(['chr1', '1', 12345])
    expect(emit('x:5').params).toEqual(['chrX', 'X', 5])
    expect(emit('M:5').params).toEqual(['chrM', 'M', 'MT', 5])
  })

  it('handles HGVS pattern', () => {
    const { sql, params } = emit('c.1234A>G')
    expect(sql).toContain('LIKE ?')
    expect(params).toEqual(['%c.1234A>G%', '%c.1234A>G%'])
  })

  it('takes _ and % in an HGVS term literally', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`CREATE TABLE cvs (cdna TEXT, aa_change TEXT);
               INSERT INTO cvs (cdna) VALUES ('c.1_2del'), ('c.112del'), ('c.1%2del')`)
      const found = (term: string): unknown[] => {
        const { sql, params } = emit(term)
        return db
          .prepare(`SELECT cdna FROM cvs WHERE ${sql} ORDER BY cdna`)
          .pluck()
          .all(...params)
      }

      expect(found('c.1_2del')).toEqual(['c.1_2del'])
      expect(found('c.1%2del')).toEqual(['c.1%2del'])
      expect(found('c.1')).toHaveLength(3)
    } finally {
      db.close()
    }
  })

  it('takes _, % and backslash in a general term literally', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`CREATE TABLE cvs (gene_symbol TEXT, consequence TEXT, omim_mim_number TEXT,
                                 func TEXT, transcript TEXT);
               INSERT INTO cvs (gene_symbol) VALUES ('A_B'), ('AXB'), ('P%Q'), ('a\\b'), ('ab')`)
      const found = (term: string): unknown[] => {
        const { sql, params } = emit(term)
        return db
          .prepare(`SELECT gene_symbol FROM cvs WHERE ${sql} ORDER BY gene_symbol`)
          .pluck()
          .all(...params)
      }

      expect(found('_')).toEqual(['A_B'])
      expect(found('%')).toEqual(['P%Q'])
      expect(found('a\\b')).toEqual(['a\\b'])
      expect(found('a_b')).toEqual(['A_B'])
    } finally {
      db.close()
    }
  })
})
