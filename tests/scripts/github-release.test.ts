import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

import {
  assertUploadTarget,
  describeLocalAssets,
  expectedReleaseAssets,
  findAssetProblems,
  selectDraft
} from '../../scripts/release/github-release.mjs'

const release = readFileSync(
  resolve(__dirname, '..', '..', '.github/workflows/release.yml'),
  'utf8'
)
const TAG = 'v1.2.3'
const draft = (id: number, tag = TAG) => ({ id, tag_name: tag, draft: true })

describe('which release a tag owns', () => {
  test('a first run finds no draft, a re-run finds the one it made', () => {
    expect(selectDraft([draft(1, 'v1.2.2')], TAG)).toBeNull()
    expect(selectDraft([draft(1, 'v1.2.2'), draft(2)], TAG)).toEqual(draft(2))
  })

  test('refuses a published tag, even beside a stray draft', () => {
    const published = { id: 3, tag_name: TAG, draft: false }
    expect(() => selectDraft([published], TAG)).toThrow(/already published/)
    expect(() => selectDraft([draft(2), published], TAG)).toThrow(/already published/)
  })

  test('refuses to guess between several drafts', () => {
    expect(() => selectDraft([draft(2), draft(4)], TAG)).toThrow(/2 draft releases \(2, 4\)/)
  })

  test('uploads must reach the release that will be published', () => {
    // The job output is a string, the API reports a number.
    expect(() => assertUploadTarget([draft(2)], TAG, '2')).not.toThrow()
    expect(() => assertUploadTarget([draft(2)], TAG, '9')).toThrow(/would publish 9/)
    expect(() => assertUploadTarget([], TAG, '9')).toThrow(/draft none/)
  })
})

describe('whether a draft is complete', () => {
  const version = '1.2.3'
  const setup = () => {
    const directory = mkdtempSync(join(tmpdir(), 'varlens-release-'))
    for (const name of expectedReleaseAssets(version)) writeFileSync(join(directory, name), name)
    const local = describeLocalAssets(directory)
    return { version, local, remote: local.map((asset) => ({ ...asset, state: 'uploaded' })) }
  }

  test('expects all three platforms and their updater metadata, not the transport zip', () => {
    expect(expectedReleaseAssets(version)).toEqual([
      'Varlens-1.2.3-arm64.dmg',
      'Varlens-1.2.3-arm64.zip',
      'Varlens-1.2.3.AppImage',
      'Varlens-1.2.3.deb',
      'Varlens-Portable-1.2.3.exe',
      'Varlens-Setup-1.2.3.exe',
      'latest-linux.yml',
      'latest-mac.yml',
      'latest.yml'
    ])
  })

  test('accepts the exact set, with or without a reported digest', () => {
    const { remote, ...rest } = setup()
    expect(findAssetProblems({ ...rest, remote })).toEqual([])
    const withoutDigest = remote.map((asset) => ({ ...asset, digest: null }))
    expect(findAssetProblems({ ...rest, remote: withoutDigest })).toEqual([])
  })

  test('rejects an empty draft, which is what the duplicate-draft bug would have published', () => {
    expect(findAssetProblems({ ...setup(), remote: [] })).toHaveLength(9)
  })

  test.each([
    ['a missing asset', (assets) => assets.slice(1), /release assets are missing/],
    [
      'a leftover asset',
      (assets) => [...assets, { ...assets[0], name: 'Varlens-1.2.2.deb' }],
      /unexpected Varlens-1\.2\.2\.deb/
    ],
    [
      'an unfinished upload',
      (assets) => [{ ...assets[0], state: 'starter' }, ...assets.slice(1)],
      /state starter/
    ],
    [
      'a truncated upload',
      (assets) => [{ ...assets[0], size: 1 }, ...assets.slice(1)],
      /1 bytes on the release/
    ],
    [
      "a previous attempt's bytes",
      (assets) => [{ ...assets[0], digest: 'sha256:old' }, ...assets.slice(1)],
      /different sha256/
    ]
  ] as [string, (assets: ReturnType<typeof setup>['remote']) => unknown[], RegExp][])(
    'rejects %s',
    (_label, change, expected) => {
      const input = setup()
      const problems = findAssetProblems({ ...input, remote: change(input.remote) as never })
      expect(problems).toHaveLength(1)
      expect(problems[0]).toMatch(expected)
    }
  )
})

describe('release.yml', () => {
  const names = release
    .slice(release.indexOf('  publish-release:'))
    .split(/\n {6}- name: /)
    .slice(1)
    .map((step) => step.split('\n')[0])

  test('never creates a release without looking for an existing draft', () => {
    expect(release).toContain('github-release.mjs ensure-draft')
    expect(release).not.toContain('-F draft=true')
  })

  test('checks the target before uploading and the assets before publishing', () => {
    const order = [
      'Download all artifacts',
      'Assert uploads reach the draft this run publishes',
      'Upload all assets to release',
      'Re-assert tag ref before publishing',
      'Assert the draft is complete before publishing',
      'Publish draft release and mark as latest'
    ].map((name) => names.indexOf(name))
    expect(order).not.toContain(-1)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  test('a re-run can replace the previous attempt’s promoted artifacts', () => {
    const uploads = release.split('uses: actions/upload-artifact@').slice(1)
    expect(uploads).toHaveLength(3)
    for (const upload of uploads) expect(upload.split('\n      - ')[0]).toContain('overwrite: true')
  })
})

describe('ensure-draft', () => {
  test('a reused draft gets the notes of this run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'github-release-'))
    const log = join(dir, 'gh.log')
    const notes = join(dir, 'notes.md')
    writeFileSync(notes, 'notes of the fixed commit')
    writeFileSync(
      join(dir, 'gh'),
      `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in *PATCH*) echo '{}' ;; *) echo '[[{"id":2,"tag_name":"${TAG}","draft":true}]]' ;; esac
`,
      { mode: 0o755 }
    )
    execFileSync(
      process.execPath,
      [
        resolve(__dirname, '..', '..', 'scripts/release/github-release.mjs'),
        ...['ensure-draft', '--repo', 'o/r', '--tag', TAG, '--notes', notes]
      ],
      { env: { ...process.env, GITHUB_OUTPUT: '', PATH: `${dir}:${process.env.PATH}` } }
    )
    expect(readFileSync(log, 'utf8')).toContain(`PATCH repos/o/r/releases/2 -F body=@${notes}`)
  })
})
