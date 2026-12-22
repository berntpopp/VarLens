import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

import {
  dependencyClosure,
  desktopPackagePlan,
  exclusionPatterns,
  planDesktopPackages,
  withExclusions
} from '../../scripts/release/desktop-packages.mjs'

const lock = {
  '': { dependencies: { desktop: '1', web: '1' } },
  'node_modules/desktop': { dependencies: { shared: '1' } },
  'node_modules/web': { dependencies: { shared: '2', '@web/a': '1', '@mixed/web': '1' } },
  'node_modules/web/node_modules/shared': { dependencies: { nested: '1' } },
  'node_modules/shared': { optionalDependencies: { '@mixed/desktop': '1', absent: '1' } },
  'node_modules/nested': {},
  'node_modules/@web/a': {},
  'node_modules/@mixed/web': {},
  'node_modules/@mixed/desktop': {}
}

describe('desktop package plan', () => {
  test('follows nested versions before hoisted ones', () => {
    expect([...dependencyClosure(lock, ['web'])]).toContain('node_modules/web/node_modules/shared')
    expect([...dependencyClosure(lock, ['web'])]).not.toContain('node_modules/shared')
  })

  test('keeps every name the desktop needs and collapses only web-only scopes', () => {
    const plan = planDesktopPackages(lock, ['desktop'])
    expect(plan.needed).toEqual(['@mixed/desktop', 'desktop', 'shared'])
    expect(exclusionPatterns(plan)).toEqual([
      '!node_modules/@mixed/web/**',
      '!node_modules/@web/**',
      '!node_modules/nested/**',
      '!node_modules/web/**'
    ])
  })
})

describe('package.json build.files', () => {
  const { files } = (
    JSON.parse(readFileSync(resolve(__dirname, '..', '..', 'package.json'), 'utf8')) as {
      build: { files: string[] }
    }
  ).build
  const plan = desktopPackagePlan()

  test('never excludes a package the desktop app requires at runtime', () => {
    // A few that must be found, so an empty plan cannot pass.
    for (const name of ['kysely', 'piscina', 'electron-updater', 'pg', '@node-rs/argon2'])
      expect(plan.needed).toContain(name)
    const excluded = (name: string) =>
      files.includes(`!node_modules/${name}/**`) ||
      files.includes(`!node_modules/${name.split('/')[0]}/**`)
    expect(plan.needed.filter(excluded)).toEqual([])
  })

  test('excludes every web-only package (fix: node scripts/release/desktop-packages.mjs --write)', () => {
    expect(plan.webOnly).toContain('fastify')
    expect(files).toEqual(withExclusions(files, exclusionPatterns(plan)))
  })
})
