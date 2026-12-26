import { describe, it, expect } from 'vitest'
import { tokenize, isDslInput } from '../../../src/shared/dsl/tokenizer'

describe('tokenizer', () => {
  it('tokenizes a simple filter rule', () => {
    const tokens = tokenize('gnomad_af:<:0.01')
    expect(tokens).toEqual([
      { type: 'column', value: 'gnomad_af', position: 0 },
      { type: 'colon', value: ':', position: 9 },
      { type: 'operator', value: '<', position: 10 },
      { type: 'colon', value: ':', position: 11 },
      { type: 'value', value: '0.01', position: 12 }
    ])
  })

  it('tokenizes compound operators', () => {
    const tokens = tokenize('cadd:>=:20')
    const opToken = tokens.find((t) => t.type === 'operator')
    expect(opToken?.value).toBe('>=')
  })

  it('tokenizes is:null operator', () => {
    const tokens = tokenize('gnomad_af:is:null')
    expect(tokens).toContainEqual(expect.objectContaining({ type: 'operator', value: 'is:null' }))
  })

  it('tokenizes is:notnull operator', () => {
    const tokens = tokenize('gnomad_af:is:notnull')
    expect(tokens).toContainEqual(
      expect.objectContaining({ type: 'operator', value: 'is:notnull' })
    )
  })

  it('tokenizes AND combinator', () => {
    const tokens = tokenize('gnomad_af:<:0.01 AND cadd:>=:20')
    expect(tokens).toContainEqual(expect.objectContaining({ type: 'combinator', value: 'AND' }))
  })

  it('tokenizes OR combinator', () => {
    const tokens = tokenize('gnomad_af:<:0.01 OR gnomad_af:is:null')
    expect(tokens).toContainEqual(expect.objectContaining({ type: 'combinator', value: 'OR' }))
  })

  it('tokenizes parentheses', () => {
    const tokens = tokenize('(gene:=:BRCA1 OR gene:=:TP53)')
    expect(tokens[0]).toEqual({ type: 'lparen', value: '(', position: 0 })
    expect(tokens[tokens.length - 1]).toEqual(
      expect.objectContaining({ type: 'rparen', value: ')' })
    )
  })

  it('tokenizes preset reference', () => {
    const tokens = tokenize('@rare_pathogenic')
    expect(tokens).toEqual([{ type: 'preset', value: 'rare_pathogenic', position: 0 }])
  })

  it('tokenizes quoted values', () => {
    const tokens = tokenize('clinvar:~:"Likely pathogenic"')
    const valueToken = tokens.find((t) => t.type === 'value')
    expect(valueToken?.value).toBe('Likely pathogenic')
  })

  it('tokenizes not-contains operator', () => {
    const tokens = tokenize('clinvar:!~:benign')
    const opToken = tokens.find((t) => t.type === 'operator')
    expect(opToken?.value).toBe('!~')
  })

  it('returns empty array for empty input', () => {
    expect(tokenize('')).toEqual([])
  })

  it('isDslInput stays fast on one long unbroken word', () => {
    const start = performance.now()
    expect(isDslInput('A'.repeat(60_000))).toBe(false)
    expect(isDslInput(`${'A'.repeat(60_000)}:x`)).toBe(false)
    expect(performance.now() - start).toBeLessThan(1_000) // quadratic: more than 10 s
  })

  it('isDslInput recognizes shorthand for known columns', () => {
    expect(isDslInput('gene_symbol:PKD1')).toBe(true)
    expect(isDslInput('gene:BRCA1')).toBe(true)
    expect(isDslInput('consequence:HIGH')).toBe(true)
    expect(isDslInput('gnomad_af:0.01')).toBe(true)
    expect(isDslInput('(gene_symbol:PKD1)')).toBe(true)
    expect(isDslInput('(@rare_pathogenic AND gene:BRCA1)')).toBe(true)
  })

  it('isDslInput rejects shorthand for unknown columns, variant coordinate keys, and URL-like text', () => {
    expect(isDslInput('unknown:value')).toBe(false)
    expect(isDslInput('PKD1:something')).toBe(false)
    expect(isDslInput('chr1:12345:A:G')).toBe(false)
    expect(isDslInput('1:12345:AT:A')).toBe(false)
    expect(isDslInput('http://example.com')).toBe(false)
    expect(isDslInput('https://example.com')).toBe(false)
  })

  it('tokenizes unquoted clinical values with operator/colon characters and combinator words', () => {
    expect(tokenize('cdna:=:c.123A>G').find((t) => t.type === 'value')?.value).toBe('c.123A>G')
    expect(tokenize('gene:=:AND').find((t) => t.type === 'value')?.value).toBe('AND')
    expect(tokenize('gene:OR').find((t) => t.type === 'value')?.value).toBe('OR')
  })

  it('treats AND/OR after unary is:null/is:notnull as combinators, not values', () => {
    const orTokens = tokenize('omim_mim_number:is:null OR clinvar:Pathogenic')
    expect(orTokens.map((t) => [t.type, t.value])).toEqual([
      ['column', 'omim_mim_number'],
      ['operator', 'is:null'],
      ['combinator', 'OR'],
      ['column', 'clinvar'],
      ['colon', ':'],
      ['value', 'Pathogenic']
    ])

    const andTokens = tokenize('cadd:is:notnull AND gnomad_af:<:0.01')
    expect(andTokens.find((t) => t.value === 'AND')?.type).toBe('combinator')
  })
})
