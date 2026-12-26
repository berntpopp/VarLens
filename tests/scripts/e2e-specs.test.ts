import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const directory = resolve(__dirname, '../e2e')
const specs = readdirSync(directory).filter((name) => name.endsWith('.e2e.ts'))
const sources = specs.map((name) => ({
  name,
  source: readFileSync(resolve(directory, name), 'utf8')
}))

const named = (matches: (source: string) => boolean): string[] =>
  sources.filter(({ source }) => matches(source)).map(({ name }) => name)

describe('Electron E2E specs', () => {
  it('launch only through the helpers, which give each run a throwaway profile', () => {
    // A direct launch runs on the developer's own VarLens data, and these specs delete cases.
    expect(specs.length).toBeGreaterThan(20)
    expect(named((source) => /\belectron\.launch\(/.test(source))).toEqual([])
  })

  it('assert something', () => {
    expect(named((source) => !/\bexpect(\.\w+)?\(/.test(source))).toEqual([])
    expect(named((source) => /expect\(true\)\.toBe\(true\)/.test(source))).toEqual([])
  })
})
