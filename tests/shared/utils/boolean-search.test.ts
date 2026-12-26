import { describe, it, expect } from 'vitest'
import {
  tokenize,
  parse,
  unquoteTerm,
  parseSearch,
  type AstNode
} from '../../../src/shared/utils/boolean-search'

describe('tokenize', () => {
  it('tokenizes single term', () => {
    expect(tokenize('BRCA1')).toEqual([{ type: 'TERM', value: 'BRCA1' }])
  })

  it('tokenizes AND expression', () => {
    expect(tokenize('BRCA1 AND TP53')).toEqual([
      { type: 'TERM', value: 'BRCA1' },
      { type: 'AND' },
      { type: 'TERM', value: 'TP53' }
    ])
  })

  it('tokenizes OR expression', () => {
    expect(tokenize('BRCA1 OR TP53')).toEqual([
      { type: 'TERM', value: 'BRCA1' },
      { type: 'OR' },
      { type: 'TERM', value: 'TP53' }
    ])
  })

  it('tokenizes NOT expression', () => {
    expect(tokenize('NOT BRCA1')).toEqual([{ type: 'NOT' }, { type: 'TERM', value: 'BRCA1' }])
  })

  it('tokenizes parenthesized expression', () => {
    expect(tokenize('(BRCA1 OR TP53) AND EGFR')).toEqual([
      { type: 'LPAREN' },
      { type: 'TERM', value: 'BRCA1' },
      { type: 'OR' },
      { type: 'TERM', value: 'TP53' },
      { type: 'RPAREN' },
      { type: 'AND' },
      { type: 'TERM', value: 'EGFR' }
    ])
  })

  it('takes a quoted word as the word, and a quoted operator as a term', () => {
    expect(tokenize(`NOT "TTN" OR „TTN“ OR “AND”`)).toEqual([
      { type: 'NOT' },
      { type: 'TERM', value: 'TTN' },
      { type: 'OR' },
      { type: 'TERM', value: 'TTN' },
      { type: 'OR' },
      { type: 'TERM', value: 'AND' }
    ])
    // Quotes alone are not an empty term, which would match everything.
    expect(tokenize('""')).toEqual([{ type: 'TERM', value: '""' }])
  })

  it.each(
    ['"A"', '“A”', '„A“', '„A”', '«A»', '»A«', "'A'", '‘A’', '‚A‘', '‹A›', '„‚A‘“', '« A »'].map(
      (quoted) => [quoted]
    )
  )('takes %s as A', (quoted) => expect(unquoteTerm(quoted)).toBe('A'))

  it.each([
    ["5'UTR", "5'UTR"],
    ["3'", "3'"],
    ['5’', '5’'],
    ["„3'“", "3'"],
    ["c.76'A", "c.76'A"]
  ])('keeps the apostrophe of %s', (term, bare) => {
    expect(unquoteTerm(term)).toBe(bare)
    expect(tokenize(`NOT ${term}`)[1]).toEqual({ type: 'TERM', value: bare })
  })

  it('treats lowercase and/or/not as terms, not operators', () => {
    expect(tokenize('anderson')).toEqual([{ type: 'TERM', value: 'anderson' }])
  })

  it('returns empty array for empty input', () => {
    expect(tokenize('')).toEqual([])
    expect(tokenize('   ')).toEqual([])
  })
})

describe('parse', () => {
  it('parses single term', () => {
    const ast = parse(tokenize('BRCA1'))
    expect(ast).toEqual({ type: 'term', value: 'BRCA1' })
  })

  it('parses AND expression', () => {
    const ast = parse(tokenize('BRCA1 AND TP53'))
    expect(ast).toEqual({
      type: 'and',
      left: { type: 'term', value: 'BRCA1' },
      right: { type: 'term', value: 'TP53' }
    })
  })

  it('parses OR expression', () => {
    const ast = parse(tokenize('BRCA1 OR TP53'))
    expect(ast).toEqual({
      type: 'or',
      left: { type: 'term', value: 'BRCA1' },
      right: { type: 'term', value: 'TP53' }
    })
  })

  it('parses NOT expression', () => {
    const ast = parse(tokenize('NOT BRCA1'))
    expect(ast).toEqual({
      type: 'not',
      operand: { type: 'term', value: 'BRCA1' }
    })
  })

  it('respects precedence: NOT > AND > OR', () => {
    const ast = parse(tokenize('BRCA1 OR TP53 AND NOT EGFR'))
    expect(ast).toEqual({
      type: 'or',
      left: { type: 'term', value: 'BRCA1' },
      right: {
        type: 'and',
        left: { type: 'term', value: 'TP53' },
        right: {
          type: 'not',
          operand: { type: 'term', value: 'EGFR' }
        }
      }
    })
  })

  it('respects explicit parentheses', () => {
    const ast = parse(tokenize('(BRCA1 OR TP53) AND NOT EGFR'))
    expect(ast).toEqual({
      type: 'and',
      left: {
        type: 'or',
        left: { type: 'term', value: 'BRCA1' },
        right: { type: 'term', value: 'TP53' }
      },
      right: {
        type: 'not',
        operand: { type: 'term', value: 'EGFR' }
      }
    })
  })

  it('AND binds tighter than OR', () => {
    const ast = parse(tokenize('A OR B AND C'))
    expect(ast).toEqual({
      type: 'or',
      left: { type: 'term', value: 'A' },
      right: {
        type: 'and',
        left: { type: 'term', value: 'B' },
        right: { type: 'term', value: 'C' }
      }
    })
  })

  it('throws on empty input', () => {
    expect(() => parse([])).toThrow()
  })

  it('throws on unbalanced parentheses', () => {
    expect(() => parse(tokenize('(BRCA1 AND TP53'))).toThrow()
  })

  it('throws on adjacent operators', () => {
    expect(() => parse(tokenize('AND AND'))).toThrow()
  })

  it('throws on trailing operator', () => {
    expect(() => parse(tokenize('BRCA1 AND'))).toThrow()
  })
})

/** The expression as text: `&`, `|`, `!`, and every term in brackets. */
function read(query: string): string {
  const show = (node: AstNode): string => {
    if (node.type === 'term') return `[${node.value}]`
    if (node.type === 'not') return `!${show(node.operand)}`
    return `(${show(node.left)} ${node.type === 'and' ? '&' : '|'} ${show(node.right)})`
  }
  return show(parseSearch(query))
}

describe('parseSearch', () => {
  it.each([
    // A phrase in quotes is one term, after NOT too.
    ['NOT "missense variant"', '![missense variant]'],
    ['BRCA1 AND NOT “missense variant”', '([BRCA1] & ![missense variant])'],
    ['NOT ("missense variant" OR HIGH)', '!([missense variant] | [HIGH])'],
    // Words side by side are all needed, and stay together under NOT.
    ['missense variant', '([missense] & [variant])'],
    ['NOT missense variant', '!([missense] & [variant])'],
    ['a b OR c', '(([a] & [b]) | [c])'],
    ['BRCA1 NOT missense', '([BRCA1] & ![missense])'],
    ['(BRCA1 OR TP53) missense', '(([BRCA1] | [TP53]) & [missense])'],
    ['NOT(BRCA1 OR TP53)', '!([BRCA1] | [TP53])'],
    ['BRCA1 / TP53', '([BRCA1] & [TP53])'],
    // Parentheses, quotes and colons inside a word.
    ['p.(Val600Glu)', '[p.(Val600Glu)]'],
    ['(p.(Val600Glu))', '[p.(Val600Glu)]'],
    ["3'UTR", "[3'UTR]"],
    ['NM_007294.4(BRCA1):c.5266dupC', '([NM_007294.4] & ([BRCA1] & [c.5266dupC]))'],
    ['NM_007294.4:c.5266dupC', '([NM_007294.4] & [c.5266dupC])'],
    ['chr1:12345', '[chr1:12345]'],
    // No valid expression: plain words.
    ['BRCA1 AND', '([BRCA1] & [AND])'],
    ['(BRCA1', '[BRCA1]'],
    ['"BRCA1 missense', '([BRCA1] & [missense])'],
    ['()', '[()]']
  ])('%s', (query, expected) => {
    expect(read(query)).toBe(expected)
  })

  it('stays shallow for a long pasted list: SQLite refuses an expression 1,000 deep', () => {
    const depth = (node: AstNode): number =>
      node.type === 'term'
        ? 1
        : node.type === 'not'
          ? 1 + depth(node.operand)
          : 1 + Math.max(depth(node.left), depth(node.right))
    const list = Array.from({ length: 5000 }, (_, i) => `GENE${i}`).join(' ')
    expect(depth(parseSearch(list))).toBeLessThan(20)
  })

  it('reads 100,000 open quotes in linear time', () => {
    const started = performance.now()
    parseSearch('"a '.repeat(100_000))
    expect(performance.now() - started).toBeLessThan(2000)
  })
})
